import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/settings-layout.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

test('Desktop About shows the loaded Server release and separate installer updates', async ({
  page
}, info) => {
  await page.addInitScript(() =>
    Object.assign(window, {
      marDesktop: {
        version: 1,
        platform: 'win32',
        desktopVersion: '0.20.0',
        overlay() {},
        appearance() {}
      }
    })
  );
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto(fixture.url + 'settings-layout.html?section=about&theme=daylight&locale=zh-CN');
  const panel = page.locator('.about-settings');
  await expect(panel.locator('.system-brand code')).toHaveText('Desktop 0.20.0 · Server 0.13.20');
  await expect(panel.getByText('MAR Desktop', { exact: true })).toBeVisible();
  await expect(panel).toContainText('安装包');
  await page.screenshot({ path: info.outputPath('desktop-about.png') });
});

test('Intelligent UI saves the account setting without inline help', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 });
  let enabled = true;
  let rejectWrite = true;
  await page.route('**/api/auth/preferences/intelligent-ui', async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { enabled } });
    if (rejectWrite) {
      rejectWrite = false;
      return route.fulfill({ status: 500, json: { error: { code: 'INTERNAL_ERROR' } } });
    }
    enabled = route.request().postDataJSON().enabled;
    return route.fulfill({ status: 204 });
  });
  await page.goto(`${fixture.url}settings-layout.html?section=appearance&locale=zh-CN`);
  const setting = page.getByRole('combobox', { name: 'Intelligent UI' });
  await expect(setting).toHaveText('开启');
  await expect(page.getByText('图表和公式仍可正常预览', { exact: false })).toHaveCount(0);
  await setting.press('Home');
  await setting.press('Enter');
  await expect(page.getByRole('alert')).toContainText('无法保存 Intelligent UI 偏好');
  await expect(setting).toHaveText('开启');
  await setting.click();
  await page.getByRole('option', { name: '关闭', exact: true }).click();
  await expect(setting).toHaveText('关闭');
  await page.reload();
  await expect(setting).toBeEnabled();
  await expect(setting).toHaveText('关闭');
  await setting.click();
  await page.getByRole('option', { name: '开启', exact: true }).click();
  await expect(setting).toHaveText('开启');
});

test('Intelligent UI shows the committed value when returning to Appearance during a save', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  let enabled = true;
  const commit = Promise.withResolvers<void>();
  const saving = Promise.withResolvers<void>();
  await page.route('**/api/auth/preferences/intelligent-ui', async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { enabled } });
    saving.resolve();
    await commit.promise;
    enabled = route.request().postDataJSON().enabled;
    await route.fulfill({ status: 204 });
  });

  try {
    await page.goto(`${fixture.url}settings-layout.html?section=appearance&locale=en-US`);
    const setting = page.getByRole('combobox', { name: 'Intelligent UI' });
    await expect(setting).toHaveText('On');
    await expect(page.getByText('does not disable diagrams or math previews')).toHaveCount(0);
    await setting.click();
    await page.getByRole('option', { name: 'Off', exact: true }).click();
    await saving.promise;
    await page.getByText('About', { exact: true }).click();
    await expect(setting).toHaveCount(0);
    await page.getByText('Appearance', { exact: true }).click();
    await expect(setting).toBeVisible();
    await expect(setting).toBeDisabled();
    commit.resolve();
    await expect(setting).toBeEnabled();
    await expect(setting).toHaveText('Off');
  } finally {
    commit.resolve();
  }
});

test('Browser cache interval saves beside the input and reports results in Feedback', async ({
  page
}, info) => {
  await page.setViewportSize({ width: 320, height: 660 });
  const endpoint = '**/api/auth/preferences/browser-settings';
  let reads = 0;
  const writes: unknown[] = [];
  await page.route(endpoint, async (route) => {
    if (route.request().method() === 'PUT') {
      writes.push(route.request().postDataJSON());
      if (writes.length === 1) {
        await route.fulfill({
          status: 500,
          json: { error: { code: 'INTERNAL_ERROR', requestId: 'cache-save-failure' } }
        });
      } else {
        await route.fulfill({ status: 204 });
      }
    } else if (++reads === 1) {
      await route.fulfill({ status: 500 });
    } else {
      await route.fulfill({ json: { revision: 1, cacheCleanupDays: 30 } });
    }
  });
  await page.goto(`${fixture.url}settings-layout.html?section=browser&locale=zh-CN`);

  const settings = page.getByRole('region', { name: '浏览器设置' });
  await expect(page.getByRole('heading', { name: '浏览器设置', level: 1 })).toBeVisible();
  const errors = page.locator('.mar-message--error');
  await expect(settings.getByText(/无法加载账号的浏览器设置/)).toBeVisible();
  await expect(errors).toHaveCount(0);
  const retry = settings.getByRole('button', { name: '重试', exact: true });
  await retry.click();

  const interval = settings.getByRole('spinbutton', { name: '清理间隔（天）' });
  const save = settings.getByRole('button', { name: '保存', exact: true });
  await expect(interval).toHaveValue('30');
  await expect(retry).toHaveCount(0);
  await expect(save).toBeDisabled();
  await expect(save.locator('svg')).toBeVisible();
  const groupBoundaries = [
    [settings.getByText('管理工作台中的浏览器偏好。'), settings.getByRole('checkbox')],
    [
      settings.getByText(/允许 MAR Agent 使用隔离浏览器/),
      settings.getByRole('heading', { name: '缓存清理周期', level: 2 })
    ],
    [save, settings.getByRole('heading', { name: '链接打开方式', level: 2 })]
  ] as const;
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 660 });
    await expect(save).toBeInViewport({ ratio: 1 });
    const inputBox = (await settings.locator('.mar-ui-input-number').boundingBox())!;
    const saveBox = (await save.boundingBox())!;
    expect(saveBox.x).toBeGreaterThan(inputBox.x + inputBox.width);
    expect(saveBox.y + saveBox.height / 2).toBeCloseTo(inputBox.y + inputBox.height / 2, 0);
    for (const [previous, next] of groupBoundaries) {
      const previousBox = (await previous.boundingBox())!;
      const nextBox = (await next.boundingBox())!;
      const gap = nextBox.y - (previousBox.y + previousBox.height);
      expect(gap).toBeGreaterThan(0);
      expect(gap).toBeLessThanOrEqual(28);
    }
  }
  await interval.fill('');
  await save.click();
  await expect(settings.getByRole('alert')).toHaveText('请输入 1–60 之间的整数。');
  expect(writes).toEqual([]);

  await interval.fill('7');
  await save.click();
  const saveError = errors.filter({ hasText: '无法保存缓存清理周期。' });
  await expect(saveError).toBeVisible();
  await expect(saveError).toContainText('请求 ID：cache-save-failure');
  await expect(settings.getByRole('alert')).toHaveCount(0);
  await expect(interval).toHaveValue('7');
  await saveError.getByRole('button', { name: '关闭' }).click();
  await expect(errors).toHaveCount(0);
  await save.click();
  const success = page.locator('.mar-message--success');
  await expect(success).toContainText('已保存到账号。');
  await expect(settings.getByText('已保存到账号。')).toHaveCount(0);
  await expect(save).toBeDisabled();
  expect(writes).toEqual([{ cacheCleanupDays: 7 }, { cacheCleanupDays: 7 }]);
  await expect(success).toHaveCSS('opacity', '1');
  await page.screenshot({
    path: info.outputPath('browser-cache-settings.png'),
    animations: 'disabled'
  });
});

test('Browser link destinations keep their labels and save independently on mobile', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 760 });
  await page.route('**/api/auth/preferences/browser-settings', (route) =>
    route.fulfill({ json: { revision: 1, cacheCleanupDays: 30 } })
  );
  await page.goto(`${fixture.url}settings-layout.html?section=browser&locale=en-US`);

  const settings = page.getByRole('region', { name: 'Browser settings' });
  const web = settings.getByRole('combobox', { name: 'Web links', exact: true });
  const local = settings.getByRole('combobox', { name: 'Local URLs and HTML links', exact: true });
  await expect(web).toHaveText('This device');
  await expect(local).toHaveText('MAR');
  await settings.getByText('Web links', { exact: true }).click();
  await expect(web).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('option', { name: 'MAR', exact: true }).click();
  await expect(web).toHaveText('MAR');
  await page.reload();
  await expect(web).toHaveText('MAR');
  await expect(local).toHaveText('MAR');
  await local.click();
  await page.getByRole('option', { name: 'This device', exact: true }).click();
  await expect(local).toHaveText('This device');
  await page.reload();
  await expect(web).toHaveText('MAR');
  await expect(local).toHaveText('This device');
});

const sections = [
  { id: 'appearance', body: '.appearance-options', selector: '.full' },
  { id: 'account', body: '.admin-sessions', selector: '.full' },
  { id: 'api-keys', body: 'ul', selector: '.user-api-keys' },
  { id: 'usage', body: '.overview', selector: '.usage-content' },
  { id: 'memory', body: '.memory-preference', selector: '.memory-settings' },
  {
    id: 'notifications',
    body: '.notification-preference',
    selector: '.notification-settings'
  },
  { id: 'quick-prompts', body: 'ul', selector: '.quick-prompts-content' },
  {
    id: 'personal-instructions',
    body: '.instruction-scopes',
    selector: '.personal-instructions'
  },
  { id: 'browser', body: ':scope > section', selector: '.browser-settings' },
  { id: 'git', body: 'ul', selector: '.personal-git-settings' },
  { id: 'shortcuts', body: '.shortcut-group', selector: '.full' },
  { id: 'about', body: '.system-brand', selector: '.about-settings' }
] as const;

for (const theme of ['daylight', 'dark']) {
  for (const { width, locale } of [
    { width: 1920, locale: 'en-US' },
    { width: 1440, locale: 'zh-CN' },
    { width: 390, locale: 'zh-CN' },
    { width: 320, locale: 'en-US' }
  ]) {
    test(`Personal settings share one breadcrumb heading and responsive body widths in ${theme} at ${width}px`, async ({
      page
    }) => {
      test.setTimeout(90_000);
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.setViewportSize({ width, height: 900 });
      await page.route('**/api/auth/preferences/browser-settings', (route) =>
        route.fulfill({ json: { revision: 1, cacheCleanupDays: 30 } })
      );
      await page.route('**/api/auth/preferences/intelligent-ui', (route) =>
        route.fulfill({ json: { enabled: true } })
      );
      await page.route('**/api/notifications/preferences', (route) =>
        route.fulfill({ json: { email: false, push: false } })
      );
      for (const section of sections) {
        await test.step(section.id, async () => {
          await page.goto(
            `${fixture.url}settings-layout.html?section=${section.id}&theme=${theme}&locale=${locale}`
          );
          const content = page.locator('.settings-content');
          const panel = content.locator(section.selector).first();
          const header = page.locator('.workbench-header');
          await expect(header.getByRole('heading', { level: 1 })).toBeVisible();
          await expect(header).toHaveCSS('border-bottom-width', '1px');
          await expect(panel.locator('.mar-settings-heading, h1')).toHaveCount(0);
          const inset = width < 768 ? 12 : 16;
          const body = panel.locator(section.body).first();
          await expect(body).toBeVisible();
          const wide = section.id === 'usage';
          const outerBox = (await content.boundingBox())!;
          const headerBox = (await header.boundingBox())!;

          expect(headerBox.x).toBeCloseTo(outerBox.x, 0);
          expect(headerBox.width).toBeCloseTo(await content.evaluate((el) => el.offsetWidth), 0);
          const bodyBox = (await body.boundingBox())!;
          expect(bodyBox.x).toBeCloseTo(outerBox.x + inset, 0);
          const available = outerBox.width - 2 * inset;
          expect(bodyBox.width).toBeCloseTo(wide ? available : Math.min(780, available), 0);
          expect(bodyBox.y).toBeGreaterThan(headerBox.y + headerBox.height);
          await expect
            .poll(async () => {
              const outer = (await content.boundingBox())!;
              const inner = (await panel.boundingBox())!;
              return {
                left: Math.round(inner.x - outer.x),
                right: Math.round(outer.x + outer.width - inner.x - inner.width),
                overflow: await content.evaluate(
                  (element) => element.scrollWidth > element.clientWidth
                )
              };
            })
            .toEqual({ left: 0, right: 0, overflow: false });

          if (section.id === 'memory') {
            await expect(panel.getByRole('textbox')).toBeVisible();
            const summary = panel.locator('.memory-body');
            await expect(summary).toContainText('LongProjectName');
            expect(await summary.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
          }

          if (section.id === 'notifications') {
            await expect(
              panel.getByRole('combobox', {
                name: locale === 'zh-CN' ? '离线接收方式' : 'Offline delivery'
              })
            ).toHaveText(locale === 'zh-CN' ? '仅站内' : 'In-app only');
          }

          if (section.id === 'appearance' || section.id === 'browser') {
            const rows = panel.locator('.mar-settings-option-row');
            if (section.id === 'appearance') {
              await expect(
                rows.getByRole('combobox', {
                  name: locale === 'zh-CN' ? '输入预测' : 'Composer Prediction',
                  exact: true
                })
              ).toBeVisible();
              await expect(rows.getByRole('combobox', { name: 'Intelligent UI' })).toHaveText(
                locale === 'zh-CN' ? '开启' : 'On'
              );
            }
            const row = rows.first();
            await expect(row.getByRole('combobox')).toBeVisible();
            const control = row.locator('.mar-ui-select');
            const label = row.locator('label');
            const bounds = (await row.boundingBox())!;
            const input = (await control.boundingBox())!;
            const text = (await label.boundingBox())!;
            const mobileGap = input.y - (text.y + text.height);
            if (width > 767) {
              expect(bounds.width).toBeCloseTo(780, 0);
              expect(input.width).toBeLessThan(320);
              expect(Math.abs(bounds.x + bounds.width - input.x - input.width)).toBeLessThan(2);
            } else {
              expect(mobileGap).toBeGreaterThan(0);
            }
            for (const option of await rows.all()) {
              const box = (await option.locator('.mar-ui-select').boundingBox())!;
              const optionLabel = (await option.locator('label').boundingBox())!;
              expect(box.x).toBeCloseTo(input.x, 0);
              expect(box.width).toBeCloseTo(input.width, 0);
              if (width > 767) {
                expect(box.y + box.height / 2).toBeCloseTo(
                  optionLabel.y + optionLabel.height / 2,
                  0
                );
              } else {
                expect(box.y - (optionLabel.y + optionLabel.height)).toBeCloseTo(mobileGap, 0);
              }
            }
          }
          if (section.id === 'browser') {
            await expect(panel.getByRole('spinbutton')).toHaveValue('30');
            await expect(panel.getByRole('checkbox')).toHaveAccessibleDescription(/MAR Agent/);
          }
          if (section.id === 'usage') {
            const refresh = header.locator('.settings-header-actions button');
            await expect(refresh).toBeEnabled();
            await expect(refresh).toHaveAccessibleName(/刷新|refresh/i);
            await refresh.click();
            await expect(refresh).toBeEnabled();
            await expect(panel.locator('.records')).toHaveAttribute('aria-busy', 'false');
            await expect(panel.locator('.management-pagination')).toHaveCount(0);
          }
          if (['quick-prompts', 'api-keys', 'git'].includes(section.id)) {
            const actions = panel.locator('.mar-settings-list-toolbar');
            const refresh = actions.getByRole('button', { name: /^(刷新|Refresh)$/u });
            const add = actions.getByRole('button').nth(1);
            await expect(refresh).toHaveText(locale === 'zh-CN' ? '刷新' : 'Refresh');
            await expect(refresh.locator('svg')).toBeVisible();
            await expect(add).toHaveClass(/mar-ui-button--primary/u);
            const left = (await refresh.boundingBox())!;
            const right = (await add.boundingBox())!;
            const summary = (await panel.locator('.mar-settings-page-summary').boundingBox())!;
            expect(left.x).toBeCloseTo(bodyBox.x, 0);
            expect(left.y).toBeGreaterThan(summary.y + summary.height);
            expect(left.y + left.height).toBeLessThan(bodyBox.y);
            for (const button of [refresh, add]) {
              await expect(button).toHaveCSS('height', width < 768 ? '32px' : '30px');
              await expect(button).toHaveCSS('font-size', '13px');
            }
            expect(left.y).toBeCloseTo(right.y, 0);
            expect(right.x - left.x - left.width).toBeCloseTo(8, 0);
            await expect(panel.getByRole('listitem').first()).toBeVisible();
            await expect(panel.getByRole('table')).toHaveCount(0);
            await expect(panel.locator('.mar-ui-pagination')).toHaveCount(0);
          }
          if (section.id === 'git' || section.id === 'api-keys') {
            const git = section.id === 'git';
            const row = panel
              .getByRole('listitem')
              .filter({ hasText: git ? 'Example Git' : 'Release automation' });
            await expect(row).toBeVisible();
            if (git) {
              await expect(panel.locator('header .mar-settings-page-summary')).toBeVisible();
              await expect(row).toContainText('git@git.example.test');
              await expect(row).toContainText('author@example.test');
              const https = panel.getByRole('listitem').filter({ hasText: 'Infrastructure' });
              await expect(https).toContainText('platform/infrastructure-deployment-tools.git');
              await expect(https).toContainText(
                locale === 'zh-CN' ? '保留原有身份' : 'Keep existing identity'
              );
            } else {
              await expect(row).toContainText(
                locale === 'zh-CN' ? '连接器管理' : 'Connector management'
              );
              const expired = panel.getByRole('listitem').filter({ hasText: 'Archive' });
              await expect(expired).toContainText(locale === 'zh-CN' ? '已过期' : 'Expired');
              await expect(expired.getByRole('button')).toHaveCount(0);
            }
            const itemName = git
              ? row.getByRole('button', { name: 'Example Git', exact: true })
              : row.getByText('Release automation', { exact: true });
            expect((await itemName.boundingBox())!.x).toBeCloseTo(bodyBox.x, 0);
            const actions = git
              ? [/^(Edit|编辑)$/u, /^(Delete|删除)$/u]
              : [/^(Rotate|轮换)$/u, /^(Revoke|撤销)$/u];
            for (const name of actions)
              await expect(row.getByRole('button', { name })).toBeInViewport({ ratio: 1 });
          }
          if (section.id === 'account') {
            const actions = panel.locator('.account-actions');
            const logout = (await actions.getByRole('button').last().boundingBox())!;
            expect(logout.y).toBeGreaterThanOrEqual(bodyBox.y + bodyBox.height);
            expect(logout.x + logout.width).toBeCloseTo(bodyBox.x + bodyBox.width, 0);
          }
          if (section.id === 'personal-instructions') {
            for (const field of [
              panel.locator('.mar-settings-page-summary'),
              panel.getByRole('textbox')
            ]) {
              const bounds = (await field.boundingBox())!;
              expect(bounds.x).toBeCloseTo(bodyBox.x, 0);
              expect(bounds.width).toBeCloseTo(bodyBox.width, 0);
            }
            await expect(content.getByRole('textbox')).toHaveValue(
              'Keep changes focused. Explain important decisions and verify the result.'
            );
          }
          await page.screenshot({
            path: test.info().outputPath(`${section.id}-${theme}-${width}.png`)
          });
        });
      }
      expect(errors).toEqual([]);
    });
  }
}

test('Usage refresh follows its page without leaving a stale action in the header', async ({
  page
}) => {
  await page.setViewportSize({ width: 1360, height: 800 });
  await page.goto(fixture.url + 'settings-layout.html?section=usage&locale=zh-CN');
  const action = page.locator('.settings-header-actions button');
  await expect(action).toBeEnabled();
  await page.getByRole('button', { name: '外观', exact: true }).click();
  await expect(page.locator('#appearance-theme')).toBeVisible();
  await expect(action).toHaveCount(0);
  await page.getByRole('button', { name: '用量统计', exact: true }).click();
  await expect(action).toHaveCount(1);
  await expect(action).toBeEnabled();
});

test('personal credential rows retain keyboard access to key ordering and Git details', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await page.goto(fixture.url + 'settings-layout.html?section=api-keys&locale=en-US');
  const first = page.locator('.user-api-keys').getByRole('listitem').first();
  await expect(first).toContainText('Release automation');
  await page.getByRole('button', { name: 'Key name' }).press('Enter');
  await expect(first).toContainText('Archive');
  await page.getByRole('button', { name: /Key name/u }).press('Enter');
  await expect(first).toContainText('Release automation');
  await page.goto(fixture.url + 'settings-layout.html?section=git&locale=en-US');
  await page.getByRole('button', { name: 'Example Git' }).press('Enter');
  await expect(page.getByRole('dialog')).toContainText('git@git.example.test');
});

test('Account actions and instruction actions use one gap, including on narrow phones', async ({
  page
}) => {
  for (const width of [320, 1365]) {
    await page.setViewportSize({ width, height: 844 });
    for (const [section, selector] of [
      ['account', '.account-actions'],
      ['personal-instructions', '.instruction-actions']
    ] as const) {
      await page.goto(`${fixture.url}settings-layout.html?section=${section}&locale=en-US`);
      const group = page.locator(selector);
      await expect(group).toBeVisible();
      if (section === 'account') {
        await expect(page.locator('.admin-sessions + .account-actions')).toBeVisible();
        const buttons = group.getByRole('button');
        await expect(buttons).toHaveCount(2);
        await expect(buttons.first()).toHaveClass(/mar-ui-button--primary/);
        await expect(buttons.last()).toHaveClass(/mar-ui-button--danger/);
        const sessions = (await page.locator('.admin-sessions').boundingBox())!;
        const end = (await buttons.last().boundingBox())!;
        expect(end.x + end.width).toBeCloseTo(sessions.x + sessions.width, 0);
        for (const button of await buttons.all()) {
          await expect(button).toHaveCSS('height', width < 768 ? '32px' : '30px');
        }
        const logout = group.getByRole('button', { name: 'Sign out' });
        await logout.press('Enter');
        const confirmation = page.locator('.mar-message-box');
        await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(confirmation).toHaveCount(0);
        await expect(logout).toBeFocused();
      }
      const spacing = await group.evaluate((el) => {
        const [a, b] = Array.from(el.querySelectorAll('button'), (button) =>
          button.getBoundingClientRect()
        );
        return { actual: b!.left - a!.right, expected: parseFloat(getComputedStyle(el).columnGap) };
      });
      expect(spacing.actual).toBeCloseTo(spacing.expected, 0);
    }
  }
});

test('Both built-in themes are selectable in Appearance on a short phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(`${fixture.url}settings-layout.html?section=appearance&locale=en-US&theme=dark`);
  const selector = page.locator('.appearance-options').getByRole('combobox').first();
  for (const [index, theme] of ['daylight', 'dark'].entries()) {
    await expect(selector).toBeInViewport({ ratio: 1 });
    await selector.click();
    const options = page.getByRole('option');
    await expect(options).toHaveCount(2);
    const option = options.nth(index);
    await expect(option).toBeInViewport({ ratio: 1 });
    const label = await option.innerText();
    await option.click();
    await expect(selector).toHaveText(label);
    expect(await page.evaluate(() => document.documentElement.dataset.theme ?? 'daylight')).toBe(
      theme
    );
    expect(
      await page.locator('.appearance-options').evaluate((el) => el.scrollWidth - el.clientWidth)
    ).toBe(0);
  }
});

test('Account actions follow the settings body when the sidebar collapses', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.goto(
    `${fixture.url}settings-layout.html?section=appearance&theme=daylight&locale=en-US`
  );
  await page.locator('.settings-nav button').first().click();
  const sessions = page.locator('.admin-sessions');
  const logout = page.locator('.account-actions button').last();
  await expect(logout).toBeVisible();
  const before = (await sessions.boundingBox())!;
  expect(before.width).toBeLessThan(780);
  expect((await logout.boundingBox())!.x + (await logout.boundingBox())!.width).toBeCloseTo(
    before.x + before.width,
    0
  );
  await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click();
  await expect.poll(async () => (await sessions.boundingBox())!.width).toBe(780);
  const after = (await sessions.boundingBox())!;
  const button = (await logout.boundingBox())!;
  expect(button.x + button.width).toBeCloseTo(after.x + after.width, 0);
});

for (const theme of ['dark', 'daylight']) {
  test(`Notification preferences automatically save one channel in ${theme}`, async ({
    page
  }, info) => {
    await page.addInitScript(() => {
      Object.defineProperty(Notification, 'permission', { get: () => 'default' });
    });
    let preferences = { email: false, push: false };
    const response = Promise.withResolvers<void>();
    const writes: unknown[] = [];
    await page.route('**/api/notifications/preferences', async (route) => {
      if (route.request().method() === 'PUT') {
        const next = route.request().postDataJSON();
        writes.push(next);
        if (writes.length === 1) await response.promise;
        if (writes.length === 3)
          return route.fulfill({
            status: 500,
            json: { error: { message: 'Fixture save failed' } }
          });
        preferences = next;
      }
      await route.fulfill({ json: preferences });
    });
    await page.setViewportSize({ width: 1360, height: 600 });
    await page.goto(
      `${fixture.url}settings-layout.html?section=notifications&theme=${theme}&locale=zh-CN`
    );
    const content = page.locator('.settings-content');
    await expect(page.getByRole('heading', { name: '通知偏好', exact: true })).toHaveCount(1);
    const channel = content.getByRole('combobox', { name: '离线接收方式' });
    const status = content.getByRole('status').filter({ hasText: '已保存通知偏好。' });
    const system = content.getByRole('checkbox', { name: '系统通知' });
    await expect(system).toBeEnabled();
    await expect(system).not.toBeChecked();
    await expect(system).toHaveAccessibleDescription('工作台在后台时，提醒新通知。');
    await expect(channel).toHaveText('仅站内');
    const label = await content.getByText('离线接收方式', { exact: true }).evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const { right, height, width } = range.getBoundingClientRect();
      return { right, height, width };
    });
    const initialChannel = (await channel.boundingBox())!;
    expect(initialChannel.x).toBeGreaterThan(label.right);
    expect(initialChannel.x - label.right).toBeLessThan(label.height * 2);
    expect(initialChannel.width).toBeLessThan(label.width * 2);
    await expect(content.getByRole('button', { name: '保存偏好' })).toHaveCount(0);
    await channel.press('Space');
    await expect(page.getByRole('listbox')).toHaveAccessibleName('离线接收方式');
    await expect(page.getByRole('option')).toHaveText(['仅站内', '邮件', '推送']);
    expect(writes).toEqual([]);
    await channel.press('ArrowDown');
    await channel.press('Enter');
    await expect.poll(() => writes).toEqual([{ email: true, push: false }]);
    await expect(channel).toHaveAttribute('aria-busy', 'true');
    await expect(channel).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('option')).toHaveCount(0);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    expect(writes).toHaveLength(1);
    await expect(status).toHaveCount(0);
    response.resolve();
    await expect(status).toBeVisible();
    expect((await channel.boundingBox())!.width).toBeLessThan(initialChannel.width);
    const device = content.locator('.system-notification-control');
    await expect(device).toHaveCSS('border-top-style', 'solid');
    const feedback = (await status.boundingBox())!;
    const deviceBox = (await device.boundingBox())!;
    expect(feedback.y + feedback.height).toBeLessThan(deviceBox.y);
    await expect(channel).toBeFocused();
    await channel.click();
    await page.getByRole('option', { name: '推送' }).click();
    await expect(status).toBeVisible();
    expect(writes).toEqual([
      { email: true, push: false },
      { email: false, push: true }
    ]);
    await content.screenshot({ path: info.outputPath('notification-preferences-desktop.png') });
    await page.setViewportSize({ width: 320, height: 660 });
    await expect(channel).toBeInViewport();
    await expect
      .poll(() => content.evaluate((element) => element.scrollWidth <= element.clientWidth))
      .toBe(true);
    await page.reload();
    await expect(channel).toHaveText('推送');
    await channel.click();
    await page.getByRole('option', { name: '仅站内' }).click();
    await expect(content.getByRole('alert')).toBeVisible();
    await expect(channel).toHaveText('推送');
    await channel.click();
    await page.getByRole('option', { name: '仅站内' }).click();
    await expect(status).toBeVisible();
    await expect(channel).toHaveText('仅站内');
    expect(writes.slice(2)).toEqual([
      { email: false, push: false },
      { email: false, push: false }
    ]);
  });
}

test('Notification preferences announce desktop permission denial in the existing status region', async ({
  page
}) => {
  await page.addInitScript(() => {
    let permission: NotificationPermission = 'default';
    Object.defineProperty(Notification, 'permission', { get: () => permission });
    Notification.requestPermission = async () => (permission = 'denied');
  });
  await page.route('**/api/notifications/preferences', (route) =>
    route.fulfill({ json: { email: false, push: false } })
  );
  await page.goto(`${fixture.url}settings-layout.html?section=notifications&locale=en-US`);
  const device = page.locator('.system-notification-control');
  const checkbox = device.getByRole('checkbox', { name: 'System notifications' });
  const status = device.getByRole('status');
  await expect(status).toBeEmpty();
  const announcement = await status.elementHandle();

  await checkbox.press('Space');
  await expect(checkbox).not.toBeChecked();
  await expect(checkbox).toBeDisabled();
  await expect(checkbox).toHaveAccessibleDescription(/Notifications are blocked/);
  await expect(status).toHaveText(/Notifications are blocked/);
  expect(await status.evaluate((current, before) => current === before, announcement)).toBe(true);
});

test.describe('Notification preferences on a touch device', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/api/notifications/preferences', (route) =>
      route.fulfill({ json: { email: false, push: false } })
    );
  });
  test.use({
    viewport: { width: 320, height: 660 },
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 15)'
  });

  for (const [action, label] of [
    ['enable', 'Enable offline Push'],
    ['retry', 'Retry offline Push']
  ] as const) {
    test(`Offline Push ${action} keeps the busy state on its own action`, async ({
      page
    }, info) => {
      const pending = Promise.withResolvers<void>();
      let requests = 0;
      await page.route('**/fixture-push-subscription', async (route) => {
        requests++;
        await pending.promise;
        await route.fulfill({ status: 204 });
      });
      await page.goto(
        `${fixture.url}settings-layout.html?section=notifications&locale=en-US&theme=daylight&push-action=${action}`
      );
      const content = page.locator('.settings-content');
      const enable = content.getByRole('button', { name: label, exact: true });
      const disable = content.getByRole('checkbox', { name: 'Offline Push', exact: true });
      await expect(enable).toBeVisible();
      await expect(disable).toBeChecked();
      await page.screenshot({
        path: info.outputPath('push-unavailable.png'),
        animations: 'disabled'
      });
      await enable.click();
      await expect(enable).toHaveAttribute('aria-busy', 'true');
      await expect(disable).toBeDisabled();
      await expect(disable).not.toHaveAttribute('aria-busy', 'true');
      await expect.poll(() => requests).toBe(1);
      await page.screenshot({ path: info.outputPath('push-enabling.png'), animations: 'disabled' });
      pending.resolve();
      await expect(content.getByText(/Offline Push is ready/)).toBeVisible();
      await expect(disable).toBeEnabled();
      await expect(enable).toHaveCount(0);
      await page.screenshot({ path: info.outputPath('push-ready.png'), animations: 'disabled' });
    });
  }

  test('keeps the offline Push status and touch action readable', async ({ page }) => {
    await page.addInitScript(() => {
      // Mobile WebKit may omit Notification entirely; the saved preference still needs an off switch.
      if ('Notification' in window)
        Object.defineProperty(Notification, 'permission', { get: () => 'granted' });
      localStorage.setItem('mar.workbench.system-notifications.v1.settings-layout-fixture', 'true');
    });
    await page.goto(`${fixture.url}settings-layout.html?section=notifications&locale=en-US`);
    const content = page.locator('.settings-content');
    const action = content.getByRole('checkbox', { name: 'Offline Push', exact: true });
    const detail = content.getByRole('status').filter({ hasText: 'Offline Push is not supported' });
    await expect(action).toBeInViewport({ ratio: 1 });
    await expect(action).toBeChecked();
    await expect(detail).toBeInViewport({ ratio: 1 });
    await expect(action).toHaveAccessibleDescription(/Offline Push is not supported/);
    const actionBox = (await action.boundingBox())!;
    const detailBox = (await detail.boundingBox())!;
    const channel = content.getByRole('combobox', { name: 'Offline delivery' });
    await expect(channel).toHaveText('In-app only');
    const labelBox = (await content.getByText('Offline delivery', { exact: true }).boundingBox())!;
    const channelBox = (await channel.boundingBox())!;
    expect(channelBox.x).toBeGreaterThan(labelBox.x + labelBox.width);
    expect(channelBox.y).toBeLessThan(labelBox.y + labelBox.height);
    expect(detailBox.x).toBeCloseTo(actionBox.x, 0);
    expect(detailBox.y).toBeGreaterThan(actionBox.y + actionBox.height);
    await action.tap();
    await expect(action).not.toBeChecked();
  });
});
