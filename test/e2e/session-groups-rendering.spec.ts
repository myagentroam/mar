import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

for (const [width, theme] of [
  [1280, 'daylight'],
  [390, 'dark']
] as const) {
  test(`Session list watch loading uses the shared spinner and retains rows at ${width}px ${theme}`, async ({
    page
  }) => {
    const fixture = await startCustomThemeFixture();
    try {
      await page.setViewportSize({ width, height: 850 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(
        `${fixture.url}session-groups.html?locale=en-US&theme=${theme}&watch-status=loading`
      );
      const sidebar = page.locator('.conversation-sidebar');
      const status = sidebar.getByRole('status', { name: 'Loading sessions…' });
      await expect(status).toBeVisible();
      await expect(status).toHaveText('');
      await expect(status).toHaveCSS('flex-grow', '0');
      await expect(status.locator('.mar-busy-indicator')).toBeVisible();
      const indicatorSize = await status.locator('.mar-busy-indicator').evaluate((indicator) => ({
        width: parseFloat(getComputedStyle(indicator).width),
        rootSize: parseFloat(getComputedStyle(document.documentElement).fontSize)
      }));
      expect(indicatorSize.width).toBeCloseTo(indicatorSize.rootSize * 0.875, 1);
      await expect(status.locator('.mar-busy-indicator')).toHaveCSS('animation-name', 'none');
      await expect(sidebar.locator('.session-row')).toHaveCount(1);

      await page.goto(
        `${fixture.url}session-groups.html?locale=en-US&theme=${theme}&watch-status=loading&empty-sessions`
      );
      await expect(status).toBeVisible();
      await expect(status).toHaveCSS('flex-grow', '1');
      await expect(sidebar.locator('.session-row')).toHaveCount(0);

      await page.goto(
        `${fixture.url}session-groups.html?locale=en-US&theme=${theme}&watch-status=failed`
      );
      await expect(sidebar.getByRole('status', { name: 'Loading sessions…' })).toHaveCount(0);
      await expect(sidebar.locator('.watch-status.failed')).toBeVisible();
      await expect(sidebar.locator('.session-row')).toHaveCount(1);
    } finally {
      await fixture.close();
    }
  });
}

test('Changing selection skips unrelated rows but keeps their unread state live', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/session-groups.html');
  try {
    await page.goto(`${fixture.url}session-groups.html?selection-probe`);
    const current = page.locator('.session-row.selected');
    await expect(current).toHaveAttribute('data-session-id', 'main');
    const badge = page.locator('[data-session-id="untouched"] .session-unread-label');
    await expect(badge).toBeVisible();
    const initial = await page.evaluate(() => Reflect.get(window, 'rowReads').splice(0));
    expect(initial).toContain('untouched');
    await page.locator('[data-session-id="second"] .session-link').click();
    await expect(current).toHaveAttribute('data-session-id', 'second');
    const reads = await page.evaluate(() => Reflect.get(window, 'rowReads'));
    expect(reads).toContain('main');
    expect(reads).not.toContain('untouched');
    await page.getByRole('button', { name: 'Mark untouched as read' }).click();
    await expect(badge).toBeHidden();
    await expect(current).toHaveAttribute('data-session-id', 'second');
  } finally {
    await fixture.close();
  }
});

test('Session rows keep their desktop and mobile density', async ({ page }, testInfo) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.setViewportSize({ width: 1280, height: 850 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`${fixture.url}session-groups.html?locale=en-US&theme=dark`);
    const groups = page.locator('.conversation-sidebar').getByRole('radiogroup');
    await expect(groups).toHaveCount(0);
    const row = page.locator('.conversation-sidebar .session-row').first();
    await row.locator('..').evaluate((item) => item.after(item.cloneNode(true)));
    const nextRow = page.locator('.conversation-sidebar .session-row').nth(1);
    await expect(row).toHaveCSS('height', '30px');
    const bounds = (await row.boundingBox())!;
    const nextBounds = (await nextRow.boundingBox())!;
    expect(nextBounds.y - (bounds.y + bounds.height)).toBe(2);
    await row.hover();
    await expect(row).toHaveCSS('height', '30px');
    const more = row.locator('.session-more-button');
    await expect(more).toHaveCSS('height', '24px');
    await more.click();
    await expect(page.getByRole('menuitem', { name: 'Rename' })).toBeVisible();
    const menu = page.locator('.session-action-menu');
    await expect(menu).toHaveAttribute('data-side', 'bottom');
    await expect(menu).toBeVisible();
    await expect(menu).not.toHaveAttribute('data-point');
    await expect(menu).not.toHaveAttribute('data-arrow');
    await expect(menu).toHaveCSS('border-radius', '12px');
    const trigger = (await more.boundingBox())!;
    const menuBounds = (await menu.boundingBox())!;
    expect(menuBounds.y - trigger.y - trigger.height).toBeCloseTo(6, 0);
    expect(menuBounds.x).toBeLessThan(trigger.x + trigger.width);
    expect(menuBounds.x + menuBounds.width).toBeGreaterThan(trigger.x);
    await page.screenshot({
      clip: { ...menuBounds, y: menuBounds.y - 12, height: menuBounds.height + 12 },
      path: testInfo.outputPath('session-menu.png')
    });
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 390, height: 850 });
    await expect(groups).toHaveCount(0);
    await expect(row).toHaveCSS('height', '32px');
    const mobileBounds = (await row.boundingBox())!;
    const nextMobileBounds = (await nextRow.boundingBox())!;
    expect(nextMobileBounds.y - (mobileBounds.y + mobileBounds.height)).toBe(2);
    await row.hover();
    await expect(row).toHaveCSS('height', '32px');
    await expect(row.locator('.session-link')).toHaveCSS('height', '32px');
  } finally {
    await fixture.close();
  }
});

test('Mobile session rows remain selectable by touch', async ({ browser }) => {
  const fixture = await startCustomThemeFixture();
  const context = await browser.newContext({
    viewport: { width: 390, height: 850 },
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    await page.goto(`${fixture.url}session-groups.html?locale=en-US&open-child`);
    const sidebar = page.locator('.conversation-sidebar');
    await expect(sidebar.getByRole('radiogroup')).toHaveCount(0);
    const row = sidebar.locator('.session-row').first();
    await expect(row).toHaveCSS('height', '32px');
    await expect(page.locator('.conversation')).toContainText('child');
    await row.locator('.session-link').tap();
    await expect(page.locator('.conversation')).toContainText('main');
  } finally {
    await context.close();
    await fixture.close();
  }
});

for (const [width, theme, locale] of [
  [1280, 'dark', 'en-US'],
  [320, 'dark', 'en-US'],
  [390, 'daylight', 'en-US'],
  [390, 'daylight', 'zh-CN'],
  [1280, 'daylight', 'zh-CN'],
  [1280, 'custom', 'zh-CN'],
  [1280, 'dark', 'zh-CN'],
  [390, 'dark', 'zh-CN']
] as const) {
  test(`Main session lists keep selection, unread rows and collaboration actions at ${width}px ${theme} ${locale}`, async ({
    page
  }, testInfo) => {
    const fixture = await startCustomThemeFixture();
    try {
      await page.setViewportSize({ width, height: 850 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(
        `${fixture.url}session-groups.html?theme=${theme}&locale=${locale}&open-child`
      );
      const chats = page.locator('.conversation-sidebar');
      const categories = chats.getByRole('radiogroup');
      await expect(categories).toHaveCount(0);
      await expect(chats.locator('.session-search')).toBeVisible();
      const trackBounds = (await chats.locator('.session-search').boundingBox())!;
      {
        const row = chats.locator('.new-session-form');
        await expect(row).toBeVisible();
        const bounds = (await row.boundingBox())!;
        expect(trackBounds.x).toBeCloseTo(bounds.x, 0);
        expect(trackBounds.x + trackBounds.width).toBeCloseTo(bounds.x + bounds.width, 0);
      }
      await expect(chats.locator('.session-state-badge')).toHaveCount(0);
      const colors = await chats.evaluate((element) => {
        const probe = document.createElement('span');
        element.append(probe);
        const color = (token: string) => {
          probe.style.color = `var(${token})`;
          return getComputedStyle(probe).color;
        };
        const result = {
          running: color('--mar-control-color-success'),
          runningText: color('--mar-ui-color-success-text'),
          primary: color('--mar-text-primary')
        };
        probe.remove();
        return result;
      });
      const dots = page.locator('.mar-session-activity.running i');
      await expect(page.locator('.conversation-header .mar-session-activity')).toHaveCount(0);
      await expect(dots).toHaveCount(2);
      for (const dot of await dots.all()) {
        await expect(dot).toHaveCSS('background-color', colors.running);
        await expect(dot).toHaveCSS('width', '6px');
        await expect(dot).toHaveCSS('animation-name', 'none');
      }
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      for (const dot of await dots.all()) await expect(dot).toHaveCSS('animation-name', 'none');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const unread = chats.locator('.session-unread-label').first();
      await expect(unread).toBeVisible();
      await expect(unread).toHaveCSS('color', colors.primary);
      await expect(unread).toHaveCSS('border-top-width', '1px');
      expect(
        await unread.evaluate((e) => parseFloat(getComputedStyle(e).borderTopRightRadius))
      ).toBeGreaterThan(0);
      await expect(page.locator('.conversation > p').first()).toHaveText('child');
      await expect(chats.locator('.session-row')).toHaveCount(1);
      await chats.locator('.session-link').click();
      await expect(page.locator('.conversation > p').first()).toHaveText('main');
      await chats.locator('.session-more-button').click();
      await expect(
        page.getByRole('menuitem', {
          name: locale === 'zh-CN' ? '移动到主会话' : 'Move to Main Sessions'
        })
      ).toHaveCount(0);
      await page
        .getByRole('menuitem', {
          name: locale === 'zh-CN' ? '查看协作网络' : 'View collaboration network'
        })
        .click();
      await expect(page.getByTestId('network-session')).toHaveText('main');
      await expect(chats.locator('.session-link')).toHaveClass(/selected/);
      await page.locator('.activity-center-trigger').click();
      await page
        .locator('.activity-tabs:visible')
        .getByRole('tab', { name: locale === 'zh-CN' ? '最近运行' : 'Recent Runs' })
        .click();
      const recent = page.locator('.recent-sessions-panel:visible');
      await expect(recent.getByRole('radiogroup')).toHaveCount(0);
      await expect(recent.locator('.session-state-badge')).toHaveCount(0);
      await expect(recent.locator('.recent-sessions-list > li')).toHaveCount(1);
      await expect(page.locator('.conversation > p').first()).toHaveText('main');
      await expect(recent.locator('.recent-session-unread')).toHaveCount(1);
      const marker = recent.locator('.recent-session-unread');
      await expect(marker).toHaveCSS(
        'background-color',
        await unread.evaluate((e) => getComputedStyle(e).backgroundColor)
      );
      const statuses = recent.locator('.recent-sessions-list .mar-activity-tag');
      await expect(statuses).toHaveText(locale === 'zh-CN' ? '运行中' : 'Running');
      await expect(statuses).toHaveCSS('color', colors.runningText);
      await recent.screenshot({
        path: testInfo.outputPath(`plain-groups-${width}-${theme}-${locale}.png`)
      });
    } finally {
      await fixture.close();
    }
  });
}

for (const [width, theme, locale] of [
  [1280, 'daylight', 'en-US'],
  [390, 'dark', 'en-US'],
  [1280, 'dark', 'zh-CN'],
  [390, 'daylight', 'zh-CN']
] as const) {
  test(`Recent session stops distinguish Canceled from Interrupted at ${width}px ${locale}`, async ({
    page
  }) => {
    const fixture = await startCustomThemeFixture();
    try {
      await page.setViewportSize({ width, height: 850 });
      await page.goto(
        `${fixture.url}session-groups.html?theme=${theme}&locale=${locale}&stop-statuses`
      );
      await page.locator('.activity-center-trigger').click();
      await page
        .locator('.activity-tabs:visible')
        .getByRole('tab', { name: locale === 'zh-CN' ? '最近运行' : 'Recent Runs' })
        .click();
      const recent = page.locator('.recent-sessions-panel');
      const statuses = recent.locator('.recent-sessions-list .mar-activity-tag');
      await expect(statuses).toHaveText(
        locale === 'zh-CN' ? ['已取消', '已中断'] : ['Canceled', 'Interrupted']
      );
      await expect(statuses.first()).toHaveAttribute('data-type', 'info');
      await expect(statuses.last()).toHaveAttribute('data-type', 'info');
      const directory = resolve(process.env.MAR_TEST_RUN_DIR ?? 'test/runs');
      await mkdir(directory, { recursive: true });
      await recent.screenshot({
        path: resolve(directory, `recent-session-stops-${width}-${theme}-${locale}.png`)
      });
    } finally {
      await fixture.close();
    }
  });
}
