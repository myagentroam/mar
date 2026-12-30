import { expect, test, type Locator, type Page } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/mar-ui/styles/theme.css
// @test-covers packages/mar-ui/components/tabs/MarTabsHeader.vue
// @test-covers packages/web-core/src/view/workbench/WorkbenchActivityCenter.vue
// @test-covers packages/web-core/src/view/workbench/WorkbenchNotificationList.vue
// @test-covers packages/web-core/src/view/workbench/NotificationPreviewStack.vue
// @test-covers packages/web-core/src/view/workbench/WorkbenchRecentSessionList.vue
// @test-covers packages/web-core/src/view/workbench/activity-list.css
// @test-covers packages/web-core/src/view/session/session-markers.css

test.use({ hasTouch: true });
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/workbench-mobile-drawer.html');
});
test.afterAll(async () => fixture.close());

async function expectActivityElevation(
  popover: Locator,
  theme: string,
  width: number,
  arrow: boolean
) {
  const dark = theme === 'dark';
  await expect(popover).toBeVisible();
  const background = await popover.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(resolvedColorToHex(background)).toBe((dark ? '#2b2b2b' : '#ffffff') + (arrow ? '' : 'eb'));
  await expect(popover).toHaveCSS('backdrop-filter', arrow ? 'none' : /blur[(]/u);
  await expect(popover).toHaveCSS('border-top-width', '1px');
  const border = await popover.evaluate((element) => getComputedStyle(element).borderTopColor);
  expect(resolvedColorToHex(border)).toBe(dark ? '#ffffff1a' : '#00000012');
  await expect(popover).toHaveCSS('border-top-left-radius', width < 768 ? '16px' : '12px');
  await expect(popover).toHaveCSS('box-shadow', /0px 10px 24px/u);
}

async function expectActivityPanels(panel: Locator, activeTab: Locator) {
  const tabs = panel.locator('.activity-tabs [role="tab"]');
  await expect(tabs).toHaveCount(2);
  await expect(panel.locator('[role="tabpanel"]')).toHaveCount(2);
  await expect(panel.getByRole('tabpanel')).toHaveCount(1);
  await expect(panel.locator('[role="tabpanel"]:visible')).toHaveCount(1);
  const identities = await tabs.evaluateAll((elements) =>
    elements.map((element) => ({ tab: element.id, panel: element.getAttribute('aria-controls')! }))
  );
  const activeId = await activeTab.getAttribute('id');
  for (const identity of identities) {
    expect(identity.tab).not.toBe('');
    expect(identity.panel).toBeTruthy();
    await expect(panel.page().locator(`[id="${identity.tab}"]`)).toHaveCount(1);
    const target = panel.page().locator(`[id="${identity.panel}"]`);
    await expect(target).toHaveCount(1);
    await expect(target).toHaveAttribute('role', 'tabpanel');
    await expect(target).toHaveAttribute('aria-labelledby', identity.tab);
    if (identity.tab === activeId) {
      await expect(target).toBeVisible();
      expect(await target.getByRole('button').count()).toBeGreaterThan(0);
    } else {
      await expect(target).toBeHidden();
      await expect(target).toHaveCSS('display', 'none');
      // Only the stable shell survives: inactive list controls cannot retain focus.
      await expect(target.locator('button, input, a, [tabindex]')).toHaveCount(0);
      await expect(target).toBeEmpty();
    }
  }
  return identities;
}

async function prepareActivityInteraction(page: Page, width = 1280) {
  await page.setViewportSize({ width, height: 760 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US`);
  await expect(page.locator('.activity-entry-count')).toHaveText('30');
  await page.clock.install();
  await page.clock.pauseAt(new Date());
  return {
    entry: page.locator('.activity-center-trigger'),
    panel: page.locator('.workbench-activity-panel:visible')
  };
}

for (const theme of ['daylight', 'dark']) {
  test(`Mixed recent runs separate source, title and status in ${theme}`, async ({
    page
  }, testInfo) => {
    for (const width of [1280, 390, 320]) {
      const zh = width !== 320;
      await page.clock.setFixedTime(new Date(2026, 11, 17, 10, 30));
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(
        `${fixture.url}workbench-mobile-drawer.html?mixed-runs&read&theme=${theme}&locale=${zh ? 'zh-CN' : 'en-US'}`
      );
      await page.locator('.activity-center-trigger').click();
      const panel = page.locator('.workbench-activity-panel:visible');
      await expect(
        panel.getByRole('tab', { name: zh ? '最近运行' : 'Recent Runs' })
      ).toHaveAttribute('aria-selected', 'true');
      const rows = panel.locator('.recent-sessions-list > li');
      await expect(rows).toHaveCount(9);
      const work = rows.first(),
        chat = rows.nth(1);
      await expect(work.locator('.recent-run-source')).toHaveText(zh ? '工作' : 'Work');
      await expect(chat.locator('.recent-run-source')).toHaveText(zh ? '对话' : 'Chat');
      await expect(chat.locator('.recent-session-title')).toHaveText('MAR');
      await expect(work.locator('.recent-run-workspace')).toHaveText('MyAgentRoam');
      await expect(chat.locator('.recent-run-workspace')).toHaveCount(0);
      await expect(work.locator('.mar-activity-tag')).toHaveAttribute('data-type', 'warning');
      await expect(chat.locator('.mar-activity-tag')).toHaveAttribute('data-type', 'success');
      await expect(work.locator('.recent-run-source')).toHaveCSS('border-top-width', '0px');
      await expect(work.locator('.recent-run-source')).toHaveCSS('padding-inline-start', '4px');
      await expect(work.locator('.mar-activity-tag')).toHaveCSS('padding-inline-start', '6px');
      expect(
        await rows.evaluateAll((els) =>
          els.every(
            (el) =>
              el.scrollWidth <= el.clientWidth &&
              el.querySelector('.recent-session-title')!.clientWidth > 0
          )
        )
      ).toBe(true);
      await expect(chat.locator('.recent-run-source')).toHaveCSS('border-top-width', '0px');
      await expect(work.locator('.mar-activity-tag')).toHaveCSS('border-top-width', '1px');
      const longWorkspaceTime = rows.nth(6).locator('time');
      expect(
        await longWorkspaceTime.evaluate(
          (el) => el.clientHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight))
        )
      ).toBe(true);
      await panel.screenshot({
        path: testInfo.outputPath(`runs-${theme}-${width}.png`),
        animations: 'disabled',
        scale: 'css'
      });
    }
  });
}

test('Empty activity tabs show only their own text on narrow screens', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 480 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&empty-activity`);
  await page.locator('.activity-center-trigger').click();
  const panel = page.locator('.workbench-activity-panel:visible');
  for (const [tab, label] of [
    ['Notifications', 'No notifications'],
    ['Recent Runs', 'No recent runs']
  ] as const) {
    await panel.getByRole('tab', { name: tab }).click();
    const empty = panel.locator('.mar-activity-empty');
    await expect(empty).toHaveText(label);
    await expect(empty).toHaveCSS('padding-block-start', '8px');
    await expect(empty).toBeInViewport();
    await expect(empty.locator('[data-mar-icon]')).toHaveCount(0);
    expect(await empty.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  }
});

test('Notifications clamp long titles and bodies without changing row actions', async ({
  page
}) => {
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 760 });
    await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&long-notification`);
    await page.locator('.activity-center-trigger').click();
    const panel = page.locator('.workbench-activity-panel:visible');
    const notification = panel.getByRole('button', { name: /^Review completed:/u });
    const title = notification.getByText(/^Review completed:/u);
    const body = notification.getByText(/^第一段通知正文/u);

    for (const [text, lines] of [
      [title, 2],
      [body, 3]
    ] as const) {
      const layout = await text.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          rows: Math.round(element.getBoundingClientRect().height / parseFloat(style.lineHeight)),
          clipped: element.scrollHeight > element.clientHeight,
          clamp: style.getPropertyValue('-webkit-line-clamp')
        };
      });
      expect(layout).toEqual({ rows: lines, clipped: true, clamp: String(lines) });
    }

    await expect(title).toHaveText(`Review completed: ${'LongReference'.repeat(12)}`);
    await expect(body).toContainText('End of notification');
    await expect(notification.getByText('Urgent', { exact: true })).toBeVisible();
    await expect(notification.getByText('Session: Review session')).toBeVisible();
    await expect(notification.locator('time')).toBeVisible();
    await expect(panel.getByRole('button', { name: /^Delete.*Review completed:/u })).toBeVisible();
    const shortBody = panel.getByText('Task completed', { exact: true }).first();
    expect(await shortBody.evaluate((element) => element.scrollHeight)).toBe(
      await shortBody.evaluate((element) => element.clientHeight)
    );
    const row = notification.locator('..');
    const remove = row.locator('.workbench-notification-delete');
    const topOffset = async () =>
      Math.abs((await remove.boundingBox())!.y - (await title.boundingBox())!.y);
    expect(await topOffset()).toBeLessThanOrEqual(4);
    const expand = row.getByRole('button', { name: 'Show full text', exact: true });
    await expect(panel.getByRole('button', { name: 'Show full text', exact: true })).toHaveCount(1);
    await expect(expand).toHaveAttribute('aria-expanded', 'false');
    if (width === 390) await expand.tap();
    else await expand.press('Enter');
    const collapse = row.getByRole('button', { name: 'Collapse', exact: true });
    await expect(collapse).toHaveAttribute('aria-expanded', 'true');
    expect(await topOffset()).toBeLessThanOrEqual(4);
    for (const [text, collapsedRows] of [
      [title, 2],
      [body, 3]
    ] as const) {
      // Firefox includes glyph overhang in scrollHeight. Verify the actual lines and
      // clipping rules rather than equating ink bounds with the line boxes.
      await expect(text).toHaveCSS('-webkit-line-clamp', 'none');
      await expect(text).toHaveCSS('overflow-y', 'visible');
      const rows = await text.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const lineHeight = parseFloat(getComputedStyle(element).lineHeight);
        const range = document.createRange();
        range.selectNodeContents(element);
        const lines = Array.from(range.getClientRects(), (rect) =>
          Math.floor((rect.top + rect.height / 2 - box.top) / lineHeight)
        );
        return { rendered: Math.round(box.height / lineHeight), content: Math.max(...lines) + 1 };
      });
      expect(rows.rendered).toBeGreaterThan(collapsedRows);
      expect(rows.rendered).toBe(rows.content);
    }
    await expect(notification.getByText('Urgent', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Opened target')).toBeEmpty();
    await collapse.click();
    await expect(expand).toHaveAttribute('aria-expanded', 'false');
    await expect(body).toHaveCSS('-webkit-line-clamp', '3');

    await notification.click();
    await expect(page.getByLabel('Opened target')).toHaveText('urgent-notification');
  }
});

test('A read confirmation reorders an urgent notification without dropping keyboard focus', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&priority-notifications`);
  const entry = page.locator('.activity-center-trigger');
  await expect(entry.locator('.activity-entry-count')).toHaveText('3');
  await entry.click();
  const panel = page.locator('.workbench-activity-panel:visible');
  const titles = panel.locator('.workbench-notification-title strong');
  const urgent = panel.getByRole('button', { name: /^Urgent workbench notification/u });
  await expect(titles).toHaveText([
    'Urgent workbench notification',
    'Workspace: Session',
    'Workspace: Session'
  ]);
  await urgent.focus();
  await expect(urgent).toBeFocused();
  await page.getByRole('button', { name: 'Confirm notification read' }).evaluate((button) => {
    (button as HTMLButtonElement).click();
  });
  await expect(titles).toHaveText([
    'Workspace: Session',
    'Workspace: Session',
    'Urgent workbench notification'
  ]);
  await expect(entry.locator('.activity-entry-count')).toHaveText('2');
  await expect(urgent.locator('.mar-unread-label')).toHaveCount(0);
  await expect(urgent).toBeFocused();
});

test('Activity hover never opens the panel or changes focus', async ({ page }) => {
  const { entry, panel } = await prepareActivityInteraction(page);
  const input = page.getByRole('textbox', { name: 'Background input' });
  await input.focus();
  await entry.hover();
  await page.clock.runFor(100);
  await expect(entry).toHaveAttribute('aria-expanded', 'false');
  await page.mouse.move(900, 650);
  await page.clock.runFor(500);
  await expect(panel).toHaveCount(0);

  await entry.hover();
  await page.clock.runFor(500);
  await expect(panel).toHaveCount(0);
  await expect(input).toBeFocused();
  await expect(page.locator('.mar-tooltip:visible')).toHaveCount(0);
  await page.mouse.move(900, 650);
  await page.clock.runFor(500);
  await expect(panel).toHaveCount(0);
  await expect(entry).toHaveAttribute('aria-expanded', 'false');
});

test('Activity clicks toggle the custom panel and pointer movement keeps its selected page', async ({
  page
}) => {
  const { entry, panel } = await prepareActivityInteraction(page);
  await entry.click();
  await expect(panel).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await panel.getByRole('tab', { name: 'Recent Runs', exact: true }).click();
  await panel.hover();
  await expect(panel.getByRole('tab', { name: 'Recent Runs', exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );
  await page.mouse.move(900, 650);
  await page.clock.runFor(500);
  await expect(panel).toBeVisible();
  await entry.click();
  await page.clock.runFor(500);
  await expect(panel).toHaveCount(0);
  await entry.click();
  await expect(panel).toBeVisible();
  await page.mouse.click(900, 650);
  await page.clock.runFor(500);
  await expect(panel).toHaveCount(0);
});

test('Activity shortcuts toggle the panel without moving focus or displaying a tooltip', async ({
  page
}) => {
  const { entry, panel } = await prepareActivityInteraction(page);
  const input = page.getByRole('textbox', { name: 'Background input' });
  await input.focus();
  for (const shortcut of ['Control+Shift+E', 'Meta+Shift+E']) {
    await page.keyboard.press(shortcut);
    await page.clock.runFor(500);
    await expect(panel).toBeVisible();
    await expect(input).toBeFocused();
    await expect(entry).not.toBeFocused();
    expect(await entry.evaluate((element) => element.matches(':focus-visible'))).toBe(false);
    await expect(page.locator('.mar-tooltip:visible')).toHaveCount(0);
    await page.keyboard.press(shortcut);
    await page.clock.runFor(500);
    await expect(panel).toHaveCount(0);
    await expect(input).toBeFocused();
  }
  await entry.hover();
  await page.clock.runFor(500);
  await expect(panel).toHaveCount(0);
  await page.keyboard.press('Control+Shift+E');
  await page.mouse.move(900, 650);
  await page.clock.runFor(500);
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await page.clock.runFor(500);
  await expect(panel).toHaveCount(0);
  await expect(input).toBeFocused();
});

test('Activity Tab navigation retains a visible focus ring and keyboard activation', async ({
  page
}) => {
  const { entry, panel } = await prepareActivityInteraction(page);
  await entry.focus();
  await page.keyboard.press('Tab');
  await expect(entry).not.toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(entry).toBeFocused();
  expect(await entry.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
  await expect(entry).toHaveCSS('outline-style', 'solid');
  await expect(entry).toHaveCSS('outline-width', '2px');
  for (const key of ['Enter', 'Space']) {
    await page.keyboard.press(key);
    await page.clock.runFor(500);
    await expect(panel).toBeVisible();
    await expect(entry).toBeFocused();
    await page.keyboard.press('Escape');
    await page.clock.runFor(500);
    await expect(panel).toHaveCount(0);
    await expect(entry).toBeFocused();
  }
});

test('Activity pointer movement cannot reopen panels after Escape or layout changes', async ({
  page
}) => {
  const { entry, panel } = await prepareActivityInteraction(page);
  await entry.click();
  await expect(panel).toBeVisible();
  await entry.hover();
  await page.keyboard.press('Escape');
  await page.clock.runFor(500);
  await expect(panel).toHaveCount(0);
  await page.mouse.move(900, 650);
  await entry.click();
  await expect(panel).toBeVisible();
  await page.setViewportSize({ width: 390, height: 760 });
  await page.clock.runFor(500);
  await expect(panel).toHaveCount(0);
  await entry.hover();
  await page.clock.runFor(500);
  await expect(panel).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 760 });
  await page.clock.runFor(500);
  await expect(panel).toHaveCount(0);
});

for (const width of [1280, 390]) {
  test(`Activity touch keeps explicit opening and closing at ${width}px`, async ({ page }) => {
    const { entry, panel } = await prepareActivityInteraction(page, width);
    await entry.focus();
    await entry.dispatchEvent('pointerenter', { pointerType: 'touch' });
    await page.clock.runFor(500);
    await expect(panel).toHaveCount(0);
    await expect(page.locator('.mar-tooltip:visible')).toHaveCount(0);
    if (width < 768) {
      await entry.hover();
      await page.clock.runFor(500);
      await expect(panel).toHaveCount(0);
    }
    await entry.tap();
    await expect(panel).toBeVisible();
    await entry.dispatchEvent('pointerleave', { pointerType: 'touch' });
    await page.clock.runFor(500);
    await expect(panel).toBeVisible();
    await entry.tap();
    await page.clock.runFor(500);
    await expect(panel).toHaveCount(0);
  });
}

for (const width of [320, 1280]) {
  test(`Upload units change without moving status, progress or cancellation at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 820 });
    await page.goto(
      `${fixture.url}workbench-mobile-drawer.html?locale=en-US&read=1&uploads=1&large-upload`
    );
    await page.locator('.activity-center-trigger').click();
    await page.getByRole('tab', { name: 'Notifications', exact: true }).click();
    const task = page.locator('.workbench-notification-upload').last();
    const status = task.getByText('Uploading', { exact: true });
    const cancel = task.getByRole('button', { name: 'Cancel' });
    const progress = task.getByRole('progressbar');
    await expect(status).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const layout = () =>
      Promise.all(
        [task, status, progress, cancel].map((item) =>
          item.evaluate((el: HTMLElement) => [el.offsetLeft, el.offsetTop, el.offsetHeight])
        )
      );
    const initial = await layout();
    for (const [bytes, label] of [
      [1048566, '1023.99 KB'],
      [1048576, '1 MB'],
      [1073731584, '1023.99 MB']
    ] as const) {
      await page.getByLabel('Received bytes').evaluate((input: HTMLInputElement, value) => {
        input.value = String(value);
        input.dispatchEvent(new Event('input'));
      }, bytes);
      await expect(progress).toHaveAttribute('aria-valuetext', `${label} / 1023.99 MB`);
      await expect(task.locator('.workbench-upload-size')).toHaveText(`${label} / 1023.99 MB`);
      expect(await layout()).toEqual(initial);
      expect(await task.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    await cancel.click();
    await expect(page.getByLabel('Opened target')).toHaveText('cancel:UPLOADING');
  });

  test(`Aggregated notifications preserve upload recovery, removal and cancellation intents at ${width}px`, async ({
    page
  }) => {
    const tasks = page.locator('.workbench-notification-upload');
    await page.setViewportSize({ width, height: 820 });
    await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&read=1&uploads=1`);
    await page.locator('.activity-center-trigger').click();
    await page.getByRole('tab', { name: 'Notifications', exact: true }).click();
    await expect(tasks).toHaveCount(2);
    const failure = tasks.first().locator('small');
    await expect(failure).toBeVisible();
    await expect(failure).toContainText('UPLOAD_INTERRUPTED');
    expect(await failure.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const progress = tasks.last().getByRole('progressbar', { name: 'report.txt' });
    await expect(progress).toHaveCSS('height', '4px');
    expect(await progress.evaluate((bar: HTMLProgressElement) => bar.position)).toBeCloseTo(
      3 / 7,
      5
    );
    await expect(progress).toHaveAttribute('aria-valuetext', /3.*\/.*7/u);
    await expect(tasks.first()).toHaveCSS('border-top-width', '0px');
    await expect(tasks.last()).toHaveCSS('border-top-width', '1px');
    await expect(page.locator('.workbench-notification-list > li').first()).toHaveCSS(
      'border-top-width',
      '1px'
    );
    const opened = page.getByLabel('Opened target');
    const retry = tasks.first().getByRole('button', { name: 'Retry', exact: true });
    const remove = tasks.first().getByRole('button', { name: 'Delete report.txt', exact: true });
    const retryBox = (await retry.boundingBox())!;
    const removeBox = (await remove.boundingBox())!;
    expect(removeBox.y + removeBox.height / 2).toBeCloseTo(retryBox.y + retryBox.height / 2, 0);
    await retry.click();
    await expect(opened).toHaveText('retry:FAILED');
    await remove.click();
    await expect(opened).toHaveText('remove:FAILED');
    await tasks.last().getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(opened).toHaveText('cancel:UPLOADING');
    await page
      .locator('.workbench-notification-list > li')
      .first()
      .getByRole('button')
      .first()
      .click();
    await expect(opened).toHaveText('notification-0');
    await expect(page.locator('.workbench-activity-panel')).toHaveCount(0);
  });
}

test.describe('Activity list feedback with a mouse', () => {
  test.use({ hasTouch: false });

  for (const theme of ['daylight', 'dark']) {
    test(`Single notification preview matches its row in the notification list in ${theme}`, async ({
      page
    }) => {
      await page.setViewportSize({ width: 1280, height: 850 });
      await page.goto(
        `${fixture.url}workbench-mobile-drawer.html?locale=en-US&theme=${theme}&preview=run`
      );
      await page.getByRole('button', { name: 'Preview notification' }).click();
      // The preview covers the fixture trigger. Leave it before measuring the idle row.
      await page.mouse.move(0, 0);
      const title = 'Workspace: Background session';
      const deleteLabel = `Delete notification ${title}`;
      const previewRow = page.locator('.activity-preview:visible li').filter({ hasText: title });
      const previewRemove = previewRow.getByRole('button', {
        name: 'Close notification preview',
        exact: true
      });
      const defaultBackground = 'rgba(0, 0, 0, 0)';
      await expect(previewRow).toHaveCSS('background-color', defaultBackground);
      await expect(previewRow).toHaveCSS('border-inline-start-width', '0px');
      await expect(previewRow.locator('.notification-unread-label')).toBeVisible();
      await expect(previewRow.getByRole('button', { name: deleteLabel })).toHaveCount(0);
      await expect(previewRemove).toBeVisible();
      await previewRemove.hover();
      await expect(previewRow).not.toHaveCSS('background-color', defaultBackground);
      await expect(previewRemove).toHaveCSS('background-color', defaultBackground);
      const hoverBackground = await previewRow.evaluate(
        (element) => getComputedStyle(element).backgroundColor
      );

      await page.locator('.activity-center-trigger').click();
      const listRow = page
        .locator('.workbench-activity-panel:visible li')
        .filter({ hasText: title });
      const listRemove = listRow.getByRole('button', { name: deleteLabel, exact: true });
      await expect(listRow).toHaveCSS('border-inline-start-width', '0px');
      await listRemove.hover();
      await expect(listRow).toHaveCSS('background-color', hoverBackground);
      await expect(listRemove).toHaveCSS('background-color', defaultBackground);
    });

    test(`Unread and read rows share the notification surface and hover feedback in ${theme}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width: 1280, height: 850 });
      await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&theme=${theme}`);
      await page.locator('.activity-center-trigger').click();
      const panel = page.locator('.workbench-activity-panel:visible');
      const row = panel.locator('.workbench-notification-list > li').first();
      const badge = row.locator('.notification-unread-label');
      const title = row.locator('.workbench-notification-title');
      const remove = row.locator('.workbench-notification-delete');
      const titleColor = await title.evaluate((element) => getComputedStyle(element).color);
      const defaultBackground = 'rgba(0, 0, 0, 0)';
      await expect(badge).toBeVisible();
      await expect(row).toHaveCSS('background-color', defaultBackground);
      await expect(row).toHaveCSS('border-inline-start-width', '0px');
      if (theme === 'dark') {
        await panel.screenshot({ path: testInfo.outputPath('notification-unread-default.png') });
      }
      await title.hover();
      await expect(row).not.toHaveCSS('background-color', defaultBackground);
      await expect(badge).toBeVisible();
      await expect(title).toHaveCSS('color', titleColor);
      const hoverBackground = await row.evaluate(
        (element) => getComputedStyle(element).backgroundColor
      );
      if (theme === 'dark') {
        await panel.screenshot({ path: testInfo.outputPath('notification-unread-hover.png') });
      }
      await remove.hover();
      await expect(row).toHaveCSS('background-color', hoverBackground);
      await expect(remove).toHaveCSS('background-color', defaultBackground);
      await row.getByRole('button').first().focus();
      await page.keyboard.press('Tab');
      await expect(remove).toBeFocused();
      await expect(remove).toHaveCSS('outline-style', 'solid');
      await panel.getByRole('button', { name: 'Mark all as read', exact: true }).click();
      await expect(badge).toHaveCount(0);
      await expect(row).toHaveCSS('background-color', defaultBackground);
      await title.hover();
      await expect(row).toHaveCSS('background-color', hoverBackground);
      await panel.getByRole('tab', { name: 'Notifications', exact: true }).hover();
      await expect(row).toHaveCSS('background-color', defaultBackground);
    });

    for (const width of [1280, 390]) {
      test(`Recent session rows match notification hover at ${width}px in ${theme}`, async ({
        page
      }, testInfo) => {
        await page.setViewportSize({ width, height: 850 });
        await page.goto(
          `${fixture.url}workbench-mobile-drawer.html?locale=en-US&theme=${theme}&child-run`
        );
        await page.locator('.activity-center-trigger').click();
        const panel = page.locator('.workbench-activity-panel:visible');
        const notice = panel.locator('.workbench-notification-list > li').first();
        const defaultBackground = 'rgba(0, 0, 0, 0)';
        await notice.hover();
        await expect(notice).not.toHaveCSS('background-color', defaultBackground);
        const hoverBackground = await notice.evaluate(
          (element) => getComputedStyle(element).backgroundColor
        );
        const recentTab = panel.getByRole('tab', { name: 'Recent Runs', exact: true });
        await recentTab.click();
        const rows = panel.locator('.recent-sessions-list > li');
        const running = rows.first();
        const completed = rows.nth(1);
        await expect(running.locator('.mar-activity-tag')).toHaveAttribute('data-type', 'success');
        await expect(completed.locator('.mar-activity-tag')).toHaveAttribute('data-type', 'info');

        for (const row of [running, completed]) {
          const status = row.locator('.mar-activity-tag');
          const statusColor = await status.evaluate((element) => getComputedStyle(element).color);
          await expect(row).toHaveCSS('background-color', defaultBackground);
          await status.hover();
          await expect(row).toHaveCSS('background-color', hoverBackground);
          await expect(row.getByRole('button')).toHaveCSS('background-color', defaultBackground);
          await expect(status).toHaveCSS('color', statusColor);
        }

        await expect(panel.getByRole('radiogroup')).toHaveCount(0);
        await expect(rows).toHaveCount(29);
        await expect(panel.getByRole('button', { name: /Session 1\b/u })).toHaveCount(0);
        const button = running.getByRole('button');
        await page.mouse.move(0, 0);
        await recentTab.focus();
        await page.keyboard.press('Tab');
        await expect(button).toBeFocused();
        await expect(button).toHaveCSS('outline-width', '2px');
        await expect(button).toHaveCSS('outline-style', 'solid');
        if (theme === 'dark' && width === 1280) {
          await rows.first().hover();
          await panel.screenshot({ path: testInfo.outputPath('recent-session-hover-dark.png') });
        }
      });
    }
  }
});

test('Activity entry distinguishes all four states and caps unread counts', async ({ page }) => {
  for (const [query, count, running] of [
    ['many-notifications=1', '99+', true],
    ['stopped=1', '30', false],
    ['read=1', '', true],
    ['read=1&stopped=1', '', false]
  ] as const) {
    await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&${query}`);
    const entry = page.locator('.activity-center-trigger');
    await expect(
      page.getByRole('button', { name: 'Preview notification', exact: true })
    ).toBeVisible();
    if (count) await expect(entry.locator('.activity-entry-count')).toHaveText(count);
    else await expect(entry.locator('.activity-entry-count')).toHaveCount(0);
    await expect(entry.locator('.activity-entry-running')).toHaveCount(running ? 1 : 0);
    await entry.click();
    await expect(
      page.getByRole('tab', { name: count ? 'Notifications' : 'Recent Runs', exact: true })
    ).toHaveAttribute('aria-selected', 'true');
  }
});

for (const width of [1280, 390]) {
  for (const theme of ['daylight', 'dark']) {
    test.describe(() => {
      test.use({ hasTouch: width < 768 });
      test(`Activity tabs share MarTabs workbench styling and preserve keyboard activation at ${width}px ${theme}`, async ({
        page
      }, testInfo) => {
        await page.setViewportSize({ width, height: 850 });
        await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&theme=${theme}`);
        const trigger = page.locator('.activity-center-trigger');
        await trigger.click();
        const panel = page.locator('.workbench-activity-panel:visible');
        const tabs = panel.locator('.activity-tabs .mar-ui-tabs__header');
        const recent = tabs.getByRole('tab', { name: 'Recent Runs', exact: true });
        const notifications = tabs.getByRole('tab', { name: 'Notifications', exact: true });
        await expect(notifications).toHaveAttribute('aria-selected', 'true');
        const identities = await expectActivityPanels(panel, notifications);
        for (const target of [recent, notifications]) {
          await target.click();
          await expect(target).toHaveAttribute('aria-selected', 'true');
          expect(await expectActivityPanels(panel, target)).toEqual(identities);
          await page.keyboard.press('Tab');
          expect(
            await panel
              .getByRole('tabpanel')
              .evaluate((element) => element.contains(document.activeElement))
          ).toBe(true);
        }
        await expect(notifications.locator('..')).toHaveCSS('border-top-width', '1px');
        await expect(tabs).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        const colors = await tabs.evaluate((element) => {
          const probe = document.createElement('span');
          element.append(probe);
          const resolve = (token: string) => {
            probe.style.color = `var(${token})`;
            return getComputedStyle(probe).color;
          };
          const colors = {
            selected: resolve('--mar-fill-selection'),
            hover: resolve('--mar-fill-row-hover'),
            primary: resolve('--mar-text-primary'),
            secondary: resolve('--mar-text-secondary')
          };
          probe.remove();
          return colors;
        });
        const expectSelectedStyle = async (tab: Locator) => {
          await expect(tab.locator('..')).toHaveCSS('background-color', colors.selected);
          await expect(tab.locator('..')).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
          await expect(tab).toHaveCSS('color', colors.primary);
          expect(
            await tab.evaluate((element) => getComputedStyle(element, '::after').content)
          ).toBe('none');
        };
        await expect(recent.locator('..')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(recent.locator('..')).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
        await expect(recent).toHaveCSS('color', colors.secondary);
        await expectSelectedStyle(notifications);
        if (width >= 768) {
          await recent.hover();
          await expect(recent.locator('..')).toHaveCSS('background-color', colors.hover);
          await expect(recent).toHaveCSS('color', colors.secondary);
          await notifications.hover();
          await expectSelectedStyle(notifications);
        }
        const overlap = await notifications.evaluate((element) => {
          const row = element.parentElement!;
          return (
            row.getBoundingClientRect().right - row.nextElementSibling!.getBoundingClientRect().left
          );
        });
        expect(overlap).toBeCloseTo(1, 1);
        await notifications.focus();
        for (const key of ['ArrowLeft', 'End', 'Home', 'ArrowRight']) {
          const target =
            key === 'ArrowLeft' || key === 'End' || key === 'ArrowRight' ? recent : notifications;
          await page.keyboard.press(key);
          await expect(target).toBeFocused();
          await expect(target).toHaveAttribute('aria-selected', 'true');
          await expect(target).toHaveCSS('outline-style', 'solid');
          await expectSelectedStyle(target);
          expect(await expectActivityPanels(panel, target)).toEqual(identities);
          await expect(trigger.locator('.activity-entry-count')).toHaveText('30');
        }
        await expect(tabs.locator('.activity-unread-count')).toHaveText('30');
        await tabs.screenshot({ path: testInfo.outputPath(`activity-tabs-${width}-${theme}.png`) });
        await recent.click();
        await recent.evaluate((element) => (element as HTMLElement).blur());
        await page.mouse.move(width - 1, 849);
        await expect(page.locator('.mar-tooltip:visible')).toHaveCount(0);
        if (width >= 768) {
          await expectActivityElevation(
            page.locator('.workbench-activity-popover:visible'),
            theme,
            width,
            false
          );
        } else {
          await expect(page.locator('.workbench-activity-popover:visible')).toHaveCount(0);
          await expect(panel).toHaveCSS('box-shadow', 'none');
        }
        await page.screenshot({
          path: testInfo.outputPath(`activity-panel-${width}-${theme}.png`),
          animations: 'disabled'
        });
      });
    });
    test(`Activity notification badges share compact dimensions at ${width}px ${theme}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 850 });
      let entryAnchor: { top: number; right: number } | undefined;
      for (const [query, count] of [
        ['one-notification=1', '1'],
        ['', '30'],
        ['many-notifications=1', '99+']
      ] as const) {
        await page.goto(
          `${fixture.url}workbench-mobile-drawer.html?locale=en-US&theme=${theme}&${query}`
        );
        const trigger = page.locator('.activity-center-trigger');
        const entryBadge = trigger.locator('.activity-entry-count');
        await expect(entryBadge).toHaveText(count);
        const anchor = await entryBadge.evaluate((element) => {
          const triggerBox = element.parentElement!.getBoundingClientRect();
          const badgeBox = element.getBoundingClientRect();
          return {
            top: badgeBox.top - triggerBox.top,
            right: triggerBox.right - badgeBox.right
          };
        });
        entryAnchor ??= anchor;
        expect(anchor.top).toBeCloseTo(entryAnchor.top, 1);
        expect(anchor.right).toBeCloseTo(entryAnchor.right, 1);
        // Leave room for the 2px inset focus ring and the badge's 1.5px isolation halo.
        expect(anchor.top).toBeGreaterThanOrEqual(3.5);
        expect(anchor.right).toBeGreaterThanOrEqual(3.5);
        if (count === '99+') {
          await trigger.focus();
          await page.keyboard.press('Tab');
          await page.keyboard.press('Shift+Tab');
          await expect(trigger).toBeFocused();
          await expect(trigger).toHaveCSS('outline-style', 'solid');
          await trigger.screenshot({ path: testInfo.outputPath('activity-trigger-99-focus.png') });
        }
        await trigger.click();
        const panel = page.locator('.workbench-activity-panel:visible');
        const tabBadge = panel.locator('.activity-unread-count');
        await expect(tabBadge).toHaveText(count);
        const badgeStyles = (element: Element) => {
          const style = getComputedStyle(element);
          const box = element.getBoundingClientRect();
          const text = document.createRange();
          text.selectNodeContents(element);
          return {
            width: box.width,
            height: box.height,
            textWidth: text.getBoundingClientRect().width,
            padding: style.padding,
            boxSizing: style.boxSizing,
            borderRadius: style.borderRadius,
            background: style.backgroundColor,
            color: style.color,
            fontFamily: style.fontFamily,
            fontSize: style.fontSize,
            fontWeight: style.fontWeight,
            lineHeight: style.lineHeight
          };
        };
        const {
          width: tabWidth,
          height: tabHeight,
          textWidth: tabTextWidth,
          ...tabStyles
        } = await tabBadge.evaluate(badgeStyles);
        const {
          width: entryWidth,
          height: entryHeight,
          textWidth: entryTextWidth,
          ...entryStyles
        } = await entryBadge.evaluate(badgeStyles);
        expect(tabStyles).toEqual(entryStyles);
        expect(tabHeight).toBeCloseTo(14, 2);
        expect(tabStyles.padding).toBe('0px 3px');
        if (count === '1') expect(tabWidth).toBeCloseTo(14, 2);
        if (count === '99+') expect(tabWidth).toBeGreaterThan(14);
        expect(tabWidth).toBeCloseTo(Math.max(14, tabTextWidth + 6), 1);
        expect(entryWidth).toBeCloseTo(Math.max(14, entryTextWidth + 6), 1);
        expect(tabWidth).toBeCloseTo(entryWidth, 2);
        expect(tabHeight).toBeCloseTo(entryHeight, 2);
        await expect(tabBadge).toBeInViewport({ ratio: 1 });
        expect(
          await panel
            .locator('.activity-tabs .mar-ui-tabs__header')
            .evaluate((tabs) => tabs.scrollWidth)
        ).toBeLessThanOrEqual(
          await panel
            .locator('.activity-tabs .mar-ui-tabs__header')
            .evaluate((tabs) => tabs.clientWidth)
        );
        if (count === '1') {
          await trigger.screenshot({ path: testInfo.outputPath('activity-trigger.png') });
          await panel
            .getByRole('tablist')
            .screenshot({ path: testInfo.outputPath('activity-tabs.png') });
        }
      }
    });

    test(`Activity center combines lists without mixing state at ${width}px ${theme}`, async ({
      page
    }, testInfo) => {
      const viewport = { width, height: 850 };
      await page.setViewportSize(viewport);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=zh-CN&theme=${theme}`);
      const trigger = page.locator('.activity-center-trigger');
      const panel = page.locator('.workbench-activity-panel:visible');
      const icon = trigger.locator('[data-mar-icon="activity-inbox"]');
      await expect(icon).toBeVisible();
      await expect(icon).toHaveAttribute('aria-hidden', 'true');
      await expect(icon).toHaveCSS('animation-name', 'none');
      const outline = icon.locator('path');
      await expect(outline).toHaveCount(1);
      const tray = await outline.evaluate((element: SVGPathElement) => {
        const { width, height } = element.getBBox();
        return { width, height };
      });
      expect(tray.width).toBeCloseTo(17.7);
      expect(tray.height).toBeCloseTo(16);
      await trigger.screenshot({ path: testInfo.outputPath('activity-entry-inbox.png') });
      await expect(trigger.locator('.activity-entry-count')).toHaveText('30');
      await expect(trigger.locator('.activity-entry-running')).toHaveCount(1);
      const colors = await trigger.evaluate((element) => {
        const probe = document.createElement('span');
        element.append(probe);
        const resolve = (value: string) => {
          probe.style.color = value;
          return getComputedStyle(probe).color;
        };
        const color = (token: string) => resolve(`var(${token})`);
        const result = {
          running: color('--mar-control-color-success'),
          page: color('--mar-bg-page'),
          chrome: color('--mar-bg-chrome'),
          divider: color('--mar-border-subtle'),
          runningText: color('--mar-color-success-text'),
          completed: color('--mar-text-secondary')
        };
        probe.remove();
        return result;
      });
      const unreadFill = theme === 'daylight' ? 'rgb(0, 95, 214)' : 'rgb(36, 114, 212)';
      expect(colors.running).not.toBe(unreadFill);
      for (const marker of ['.activity-entry-count', '.activity-entry-running']) {
        await expect(trigger.locator(marker)).toHaveCSS(
          'box-shadow',
          `${width >= 768 ? colors.page : colors.chrome} 0px 0px 0px 1.5px`
        );
      }
      await expect(trigger.locator('.activity-entry-count')).toHaveCSS(
        'background-color',
        unreadFill
      );
      await expect(trigger.locator('.activity-entry-count')).toHaveCSS(
        'color',
        'rgb(255, 255, 255)'
      );
      await expect(trigger.locator('.activity-entry-running')).toHaveCSS(
        'background-color',
        colors.running
      );
      await expect(page.locator('.workbench-notification-trigger')).toHaveCount(0);
      await trigger.tap();
      await expect(panel.getByRole('tab', { name: /通知/ })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      const notificationBadge = panel
        .getByRole('tab', { name: /通知/ })
        .locator('.activity-unread-count');
      await expect(notificationBadge).toHaveCSS('background-color', unreadFill);
      await expect(notificationBadge).toHaveCSS('color', 'rgb(255, 255, 255)');
      const notices = panel.locator('.workbench-notification-list > li');
      await expect(notices).toHaveCount(30);
      await expect(notices.first().locator('.notification-unread-label')).toBeVisible();
      await expect(notices.first()).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(notices.first()).toHaveCSS('border-top-width', '0px');
      await expect(notices.nth(1)).toHaveCSS('border-top-color', colors.divider);
      await expect(notices.last()).toHaveCSS('border-bottom-width', '0px');
      await expect(trigger.locator('.activity-entry-count')).toHaveText('30');
      await expect(panel).toBeInViewport({ ratio: 1 });
      const box = await panel.boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(240);
      expect(
        (await panel.locator('.activity-tabs .mar-ui-tabs__header').boundingBox())!.height
      ).toBeLessThan(60);
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      expect(box!.y + box!.height).toBeLessThanOrEqual(850);
      if (width >= 768) {
        const anchor = await trigger.boundingBox();
        expect(box!.x).toBeGreaterThan(anchor!.x + anchor!.width);
      }
      const scroll = panel.locator('.workbench-notification-section');
      await scroll.evaluate((element) => (element.scrollTop = element.scrollHeight));
      await expect(panel.getByRole('button', { name: '全部标记已读' })).toBeInViewport();
      await expect(panel.locator('.workbench-notification-list > li').last()).toBeInViewport();
      await scroll.evaluate((element) => (element.scrollTop = 0));
      await page.screenshot({
        path: testInfo.outputPath(`activity-${width}-${theme}-notifications.png`),
        animations: 'disabled'
      });
      await panel.getByRole('button', { name: '全部标记已读' }).click();
      await expect(trigger.locator('.activity-entry-count')).toHaveCount(0);
      await expect(panel.getByRole('tab', { name: /通知/ })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      await expect(trigger.locator('.activity-entry-running')).toHaveCount(1);
      await trigger.tap();
      await expect(panel).toHaveCount(0);
      await trigger.tap();
      await expect(panel.getByRole('tab', { name: '最近运行', exact: true })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      await expect(panel.locator('.activity-running-count')).toHaveText('活动任务：1');
      await expect(panel.locator('.session-state-badge')).toHaveCount(0);
      await expect(panel.locator('.recent-sessions-list > li')).toHaveCount(30);
      const statuses = panel.locator('.recent-sessions-list .mar-activity-tag');
      await expect(statuses.first()).toHaveText('运行中');
      await expect(statuses.first()).toHaveAttribute('data-type', 'success');
      await expect(statuses.first()).toHaveCSS('color', colors.runningText);
      await expect(statuses.nth(1)).toHaveAttribute('data-type', 'info');
      await expect(statuses.nth(1)).toHaveCSS('color', colors.completed);
      await page.screenshot({
        path: testInfo.outputPath(`activity-${width}-${theme}-recent.png`),
        animations: 'disabled'
      });
      const row = panel.locator('.recent-sessions-list button').first();
      await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await row.hover();
      expect(await page.evaluate(() => matchMedia('(any-hover: hover)').matches)).toBe(false);
      await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(row.locator('..')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(statuses.first()).toHaveCSS('color', colors.runningText);
      await page.mouse.move(viewport.width - 1, viewport.height - 1);
      await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(panel.getByRole('radiogroup')).toHaveCount(0);
      await expect(page.locator('output')).toHaveText('');
      await panel.locator('.recent-sessions-list button').first().tap();
      await expect(panel).toHaveCount(0);
      await expect(page.locator('output')).toHaveText('session-0');
    });
  }
  for (const theme of ['daylight', 'dark']) {
    test(`Activity previews stay near the entry without stealing menus or focus at ${width}px ${theme}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 760 });
      await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&theme=${theme}`);
      const trigger = page.locator('.activity-center-trigger');
      const input = page.getByRole('textbox', { name: 'Background input' });
      const previewButton = page.getByRole('button', { name: 'Preview notification' });
      const announcePreview = () =>
        previewButton.evaluate((button: HTMLButtonElement) => {
          // Deliver the fixture notification without simulating a click outside an open menu.
          button.dispatchEvent(new MouseEvent('click', { bubbles: false }));
        });
      await input.focus();
      await announcePreview();
      const preview = page.locator('.activity-preview:visible');
      await expect(preview).toContainText('Application update available');
      await expect(preview).toContainText('0.10.2');
      await expect(input).toBeFocused();
      await expect(trigger).toHaveAttribute('aria-expanded', 'false');
      const popover = page.locator('.workbench-activity-popover:visible');
      await expectActivityElevation(popover, theme, width, width >= 768);
      await expect(preview.locator('li.unread')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(preview.locator('li.unread')).toHaveCSS('border-inline-start-width', '0px');
      const radius = await popover.evaluate(
        (element) => getComputedStyle(element).borderTopLeftRadius
      );
      expect(parseFloat(radius)).toBeGreaterThan(0);
      for (const corner of ['top-left', 'top-right', 'bottom-left', 'bottom-right'])
        await expect(preview).toHaveCSS(`border-${corner}-radius`, radius);
      await expect(preview).toHaveCSS('overflow', 'hidden');
      if (width >= 768) {
        await expect(popover).toHaveAttribute('data-side', 'right');
        await expect(popover).toHaveAttribute('data-arrow');
        const { arrow, surface } = await popover.evaluate((element) => {
          const style = getComputedStyle(element, '::before');
          const panel = getComputedStyle(element);
          return {
            arrow: [style.backgroundColor, style.borderTopColor, style.borderLeftColor, style.left],
            surface: [panel.backgroundColor, panel.borderTopColor]
          };
        });
        expect(resolvedColorToHex(arrow[0]!)).toBe(resolvedColorToHex(surface[0]!));
        expect(arrow.slice(1, 3)).toEqual([surface[1], surface[1]]);
        expect(parseFloat(arrow[3]!)).toBeLessThan(0);
      } else await expect(popover).not.toHaveAttribute('data-arrow');
      await expect(popover).toHaveCSS('opacity', '1');
      await page.screenshot({
        path: testInfo.outputPath(`notification-preview-${width}-${theme}.png`),
        animations: 'disabled'
      });
      const box = await preview.boundingBox();
      const anchor = await trigger.boundingBox();
      if (width >= 768) expect(box!.x).toBeGreaterThan(anchor!.x + anchor!.width);
      else {
        expect(box!.y).toBeGreaterThan(anchor!.y + anchor!.height);
        const bar = await page.locator('.workbench-navigation-bar').boundingBox();
        const surface = await popover.boundingBox();
        expect(surface!.y - (bar!.y + bar!.height)).toBeGreaterThanOrEqual(8);
      }
      await trigger.tap();
      await expect(preview).toHaveCount(0);
      const panel = page.locator('.workbench-activity-panel:visible');
      await panel.getByRole('tab', { name: 'Recent Runs', exact: true }).click();
      await announcePreview();
      await expect(preview).toHaveCount(0);
      await expect(panel).toBeVisible();
      await expect(panel.getByRole('tab', { name: 'Recent Runs', exact: true })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      await page.keyboard.press('Escape');
      await expect(panel).toHaveCount(0);
      if (width < 768) {
        await page.getByTestId('workbench-brand').getByRole('button').tap();
        await page.getByRole('menuitemradio', { name: 'Work', exact: true }).tap();
        const workspaceMenu = page.locator('.workspace-tree.mobile-open');
        await expect(workspaceMenu).toBeVisible();
        await announcePreview();
        await expect(preview).toHaveCount(0);
        await expect(workspaceMenu).toBeVisible();
      }
    });
  }
}

test('notification preview follows an opening modal without stealing focus or dismissing itself', async ({
  page
}) => {
  await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&preview=run`);
  await page.getByRole('button', { name: 'Preview notification' }).click();
  await expect(page.locator('.activity-preview')).toBeVisible();
  // A programmatic opening is not an outside pointer dismissal.
  await page.getByRole('button', { name: 'Open guarded details' }).dispatchEvent('click');
  const dialog = page.getByRole('dialog', { name: 'Guarded details' });
  await expect(dialog.locator('.activity-preview')).toBeVisible();
  await expect(dialog.locator('[data-mar-dialog-panel]')).toBeFocused();
  await page
    .locator('button')
    .filter({ hasText: /^Open image preview$/ })
    .dispatchEvent('click');
  const image = page.locator('dialog[open]').filter({ has: page.locator('.file-preview-surface') });
  await expect(image.locator('.activity-preview')).toBeVisible();
  await image.locator('.mar-ui-dialog__header button').first().dispatchEvent('click');
  await expect(image).toHaveCount(0);
  await expect(dialog.locator('.activity-preview')).toBeVisible();
  await dialog.getByRole('button', { name: /^Workspace: Background session/ }).click();
  await expect(page.getByRole('dialog', { name: 'Confirm discard' })).toBeVisible();
});

for (const action of ['accept', 'cancel', 'image', 'locked', 'confirmation', 'nested', 'mobile']) {
  test(`modal notification preview respects ${action}`, async ({ page }) => {
    await page.goto(
      `${fixture.url}workbench-mobile-drawer.html?locale=en-US&preview=run&${action}`
    );
    if (action === 'mobile') await page.setViewportSize({ width: 390, height: 820 });
    const image = action === 'image';
    const confirmation = action === 'confirmation';
    await page
      .getByRole('button', {
        name: image ? 'Open image preview' : confirmation ? 'Open alert' : 'Open guarded details'
      })
      .click();
    const dialog = page.locator('dialog[open]');
    await expect(dialog).toHaveCount(1);
    const draft = page.getByLabel('Draft');
    if (!image && !confirmation) await draft.fill('Keep me');
    if (action === 'nested') {
      await page
        .locator('button')
        .filter({ hasText: /^Open image preview$/ })
        .dispatchEvent('click');
      await expect(dialog).toHaveCount(2);
    }
    // Simulate notification delivery without moving focus out of the modal.
    await page
      .locator('button')
      .filter({ hasText: /^Preview notification$/ })
      .evaluate((button) => (button as HTMLButtonElement).click());
    const preview = dialog.locator('.activity-preview');
    await expect(preview).toBeVisible();
    if (!image && !confirmation && action !== 'nested') await expect(draft).toBeFocused();
    await preview.getByRole('button', { name: /^Workspace: Background session/ }).click();
    const opened = page.locator('output[aria-label="Opened target"]');
    if (confirmation || action === 'locked') {
      await expect(preview).toBeHidden();
      await expect(dialog).toHaveCount(1);
      await expect(opened).toBeEmpty();
      return;
    }
    if (!image) {
      const guard = page.getByRole('dialog', { name: 'Confirm discard' });
      await expect(guard).toBeVisible();
      await expect(opened).toBeEmpty();
      await guard
        .getByRole('button', { name: action === 'cancel' ? 'Cancel' : 'OK', exact: true })
        .click();
      if (action === 'cancel') {
        await expect(guard).toHaveCount(0);
        await expect(draft).toHaveValue('Keep me');
        await expect(opened).toBeEmpty();
        return;
      }
    }
    await expect(opened).toHaveText('run-preview');
    await expect(dialog).toHaveCount(0);
  });
}

async function loadOfficialBot(page: Page, scale?: number, query = 'empty-activity') {
  const directory = process.env['MAR_TEST_EXTENSION_DIR'];
  test.skip(!directory, 'Provide the official Bot package');
  const { execFileSync } = await import('node:child_process');
  await page.route('**/fixture-bot/*.js', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: execFileSync('unzip', [
        '-p',
        directory + '/mar-bot.zip',
        new URL(route.request().url()).pathname.split('/').pop()!
      ])
    })
  );
  await page.route(isGrowthWindow, (route) => {
    const to = Number(new URL(route.request().url()).searchParams.get('to'));
    return route.fulfill({
      json: { asOf: to, availableFrom: to - 30 * 86400000, selected: { totalTokens: '0' } }
    });
  });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&preview=run&${query}`);
  if (scale)
    await page.route('**/api/experimental/apps/bot/settings', (route) =>
      route.fulfill({ json: { snapshotId: 'test', items: [{ key: 'size', value: scale + 'x' }] } })
    );
  await activateBot(page, !scale);
}
async function activateBot(page: Page, preview: boolean) {
  await page.evaluate(async (preview) => {
    const module = await import(location.origin + '/fixture-bot/extension.js');
    const controller = new AbortController();
    module.default({
      signal: controller.signal,
      preview,
      appId: 'bot',
      snapshotId: 'test',
      accountScope: 'test',
      workbench: {
        getState: () => ({ locale: new URLSearchParams(location.search).get('locale') }),
        subscribe: (update: (state: unknown) => void) =>
          window.addEventListener(
            'switch-bot-tab',
            () => update({ locale: 'en-US', mobile: true }),
            { signal: controller.signal }
          )
      }
    });
    window.addEventListener('end-preview', () => controller.abort(), { once: true });
  }, preview);
}

for (const scale of [1, 3])
  test(`Official Bot passes transparent hits through and restores its dragged position at ${scale}x`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 960, height: 740 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await loadOfficialBot(page, scale);
    const pet = page.locator('[data-mar-bot] #pet');
    const panel = page.locator('[data-mar-bot] #inbox');
    await expect(pet).toHaveCSS('width', `${112 * scale}px`);
    const box = (await pet.boundingBox())!;
    await page.evaluate(() => {
      const under = document.createElement('button');
      under.id = 'under-bot';
      under.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:4';
      under.onclick = () => (under.textContent += '!');
      document.body.append(under);
    });
    const x = box.x + 56 * scale;
    await page.mouse.click(x, box.y + 13 * scale);
    await expect(page.locator('#under-bot')).toHaveText('!', { timeout: 1500 });
    await page.touchscreen.tap(x, box.y + 13 * scale);
    await expect(page.locator('#under-bot')).toHaveText('!!');
    await expect(panel).toBeHidden();
    const y = box.y + 48 * scale;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 80, y - 20);
    await page.mouse.up();
    await expect(panel).toBeHidden();
    await page.reload();
    await activateBot(page, false);
    await expect(pet).toHaveCSS('width', `${112 * scale}px`);
    expect(await pet.boundingBox()).toMatchObject({ x: box.x - 80, y: box.y - 20 });
    await page.mouse.click(x - 80, y - 20);
    await expect(panel).toBeVisible();
    await pet.press('Escape');
    await expect(panel).toBeHidden();
    await pet.press('Enter');
    await expect(panel).toBeVisible();
  });

// The initial growth settlement and today's statistics share one API.
function isGrowthWindow(url: URL) {
  const from = Number(url.searchParams.get('from'));
  const to = Number(url.searchParams.get('to'));
  return url.pathname === '/api/me/usage/overview' && to - from === 30 * 86400000;
}

test('Official Bot shows cached usage while refreshing and retains it after a failed refresh', async ({
  page
}) => {
  await page.setViewportSize({ width: 1100, height: 780 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install({ time: new Date(2026, 0, 5, 10) });
  const pending = Promise.withResolvers<void>();
  let calls = 0;
  await page.route('**/api/me/usage/overview?*', async (route) => {
    const n = ++calls;
    if (n === 2) await pending.promise;
    if (n === 3) return route.fulfill({ status: 503 });
    if (n === 4)
      return route.fulfill({ json: { selected: { requests: '0', unknownRequests: '0' } } });
    const row = {
      requests: n === 5 ? '0' : '38',
      unknownRequests: '0',
      inputTokens: '1000',
      cacheReadTokens: '846',
      totalTokens: n === 1 ? '1832640' : '1954012'
    };
    await route.fulfill({
      json: {
        selected: row,
        last7Days: { ...row, totalTokens: '12469738', cacheReadTokens: '802' }
      }
    });
  });
  await loadOfficialBot(page);
  const bot = page.locator('[data-mar-bot]');
  const pet = bot.locator('#pet'),
    bubble = bot.locator('#inbox .stats');
  const refresh = bubble.getByRole('progressbar');
  await pet.click();
  await expect(bubble).toContainText('1.83M');
  await expect(bubble).toContainText('12.5M');
  await pet.click();
  await pet.click();
  expect(calls).toBe(1);
  await page.clock.fastForward(600_001);
  await pet.click();
  await pet.click();
  try {
    await expect(refresh).toBeVisible({ timeout: 1500 });
    await expect(bubble).toContainText('1.83M');
    await pet.click();
    await pet.click();
    await expect(bubble).toContainText('1.83M');
  } finally {
    pending.resolve();
  }
  await expect(bubble).toContainText('1.95M');
  await expect(refresh).toHaveCount(0);
  await page.clock.fastForward(600_001);
  await pet.click();
  await pet.click();
  await expect(bubble).toContainText('Refresh failed');
  await expect(bubble).toContainText('1.95M');
  await page.clock.fastForward(600_001);
  await pet.click();
  await pet.click();
  await expect(bubble).toContainText('Refresh failed', { timeout: 1500 });
  await expect(bubble).toContainText('1.95M');
  await expect(bubble).toContainText('12.5M');
  await page.clock.fastForward(600_001);
  await pet.click();
  await pet.click();
  await expect(bubble.locator('span')).toHaveText(['Today', '—', '—', '7 days', '—', '—']);
  await expect(bubble).not.toContainText('Refresh failed');
  expect(calls).toBe(5);
});

test('Official Bot retries stalled usage and rounds across token units', async ({ page }) => {
  await page.clock.install({ time: new Date(2026, 0, 5, 10) });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const stall = Promise.withResolvers<void>();
  let calls = 0;
  await page.route('**/api/me/usage/overview?*', async (route) => {
    const n = ++calls;
    if (n === 1) {
      await stall.promise;
      return route.abort();
    }
    const row = {
      requests: '1',
      unknownRequests: '0',
      inputTokens: '0',
      totalTokens: n === 2 ? '12500' : '999500000'
    };
    await route.fulfill({
      json: { selected: row, last7Days: { ...row, totalTokens: '1250000000' } }
    });
  });
  await loadOfficialBot(page);
  const pet = page.locator('[data-mar-bot] #pet'),
    bubble = page.locator('[data-mar-bot] #inbox .stats');
  await pet.click();
  try {
    await expect.poll(() => calls).toBe(1);
    await page.clock.fastForward(5500);
    await expect(bubble).toContainText('Usage unavailable', { timeout: 1200 });
    await page.clock.fastForward(600_001);
    await pet.click();
    await pet.click();
    await expect(bubble.locator('span')).toHaveText([
      'Today',
      '12.5K',
      '—',
      '7 days',
      '1.25B',
      '—'
    ]);
    await page.clock.fastForward(600_001);
    await pet.click();
    await pet.click();
    await expect(bubble.locator('span').nth(1)).toHaveText('1B');
  } finally {
    stall.resolve();
  }
});

test('Official Bot keeps its right-edge position inside a native notification', async ({
  page
}) => {
  await page.setViewportSize({ width: 960, height: 740 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await loadOfficialBot(page, 1);
  const pet = page.locator('[data-mar-bot] #pet');
  const before = (await pet.boundingBox())!;
  await page.getByRole('button', { name: 'Preview notification' }).click();
  const bubble = page.locator('[data-mar-bot] output');
  await expect(bubble).toBeVisible();
  await expect.poll(() => pet.boundingBox(), { timeout: 1500 }).toEqual(before);
  await expect(bubble).toBeInViewport({ ratio: 1 });
  await bubble.locator('button').click();
  await expect(bubble).toBeHidden();
  expect(await pet.boundingBox()).toEqual(before);
});

const resizeBotViewport = (page: Page, height: number, offsetTop: number) =>
  page.evaluate(
    ([height, offsetTop]) => {
      Object.defineProperties(visualViewport!, {
        height: { configurable: true, value: height },
        offsetTop: { configurable: true, value: offsetTop }
      });
      visualViewport!.dispatchEvent(new Event('resize'));
      visualViewport!.dispatchEvent(new Event('scroll'));
    },
    [height, offsetTop]
  );

test('Official Bot restores its saved anchor after visual viewport changes', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.addInitScript(() =>
    localStorage.setItem('mar-bot:test:bot', JSON.stringify({ x: 270, y: 650 }))
  );
  await loadOfficialBot(page, 1);
  const pet = page.locator('[data-mar-bot] #pet');
  const before = (await pet.boundingBox())!;
  expect(before).toMatchObject({ x: 270, y: 650 });
  await resizeBotViewport(page, 420, 50);
  await expect.poll(async () => (await pet.boundingBox())!.y, { timeout: 1500 }).toBe(374);
  await page.getByRole('button', { name: 'Preview notification' }).click();
  const bubble = page.locator('[data-mar-bot] output');
  await expect(bubble).toBeVisible();
  const box = (await bubble.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(50);
  expect(box.y + box.height).toBeLessThanOrEqual(470);
  await resizeBotViewport(page, 800, 0);
  await expect.poll(() => pet.boundingBox()).toEqual(before);
});

test('Official Bot fits a short visual viewport and restores its configured size', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await loadOfficialBot(page, 3);
  const pet = page.locator('[data-mar-bot] #pet');
  await expect(pet).toHaveCSS('height', '288px');
  const before = await pet.boundingBox();
  await resizeBotViewport(page, 240, 60);
  await expect(pet).toHaveCSS('height', '192px', { timeout: 1500 });
  const box = (await pet.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(60);
  expect(box.y + box.height).toBeLessThanOrEqual(300);
  await resizeBotViewport(page, 800, 0);
  await expect.poll(() => pet.boundingBox()).toEqual(before);
});

test('Official Bot measures the new mobile composer after a tab switch', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await loadOfficialBot(page);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('switch-bot-tab'));
    const host = document.createElement('div');
    host.className = 'composer-host';
    host.innerHTML =
      '<div class="composer" style="position:fixed;bottom:0;height:120px;width:100%;box-sizing:border-box"></div>';
    document.body.append(host);
  });
  const pet = page.locator('[data-mar-bot] #pet');
  const top = async () => (await pet.boundingBox())!.y;
  await expect.poll(top, { timeout: 1500 }).toBe(576);
  await resizeBotViewport(page, 681, 0);
  await expect.poll(top).toBe(576);
  await resizeBotViewport(page, 679, 0);
  await expect.poll(top).toBe(575);
  await resizeBotViewport(page, 800, 0);
  await expect.poll(top).toBe(576);
});

test('Official Bot redirects only current notification previews and releases the page on abort', async ({
  page
}) => {
  await loadOfficialBot(page);
  await page.getByRole('button', { name: 'Preview notification' }).click();
  const bubble = page.locator('[data-mar-bot] output button');
  await expect(bubble.locator('strong')).toHaveText('Workspace: Background session');
  await expect(bubble.locator('b')).toHaveText('1');
  await expect(page.locator('[data-mar-bot] #mail')).toBeHidden();
  await expect(bubble.locator('span')).toHaveText('Task completed');
  await expect(page.locator('.activity-preview')).toBeHidden();
  await bubble.locator('span').click();
  await expect(page.locator('output[aria-label="Opened target"]')).toHaveText('run-preview');
  await page.evaluate(() => window.dispatchEvent(new Event('end-preview')));
  await expect(page.locator('[data-mar-bot]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Preview notification' }).click();
  await expect(page.locator('.activity-preview')).toBeVisible();
});

test('Official Bot wraps text previews on narrow screens and omits empty messages', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const preview = async (message: string) => {
    await loadOfficialBot(
      page,
      undefined,
      'empty-activity&preview-title=MyAgentRoam%3A+MAR+Mini+Apps&preview-message=' +
        encodeURIComponent(message)
    );
    await page.getByRole('button', { name: 'Preview notification' }).click();
  };
  const bubble = page.locator('[data-mar-bot] output');
  const message = '<b>Task completed</b> ' + 'x'.repeat(400);
  await preview(message);
  await expect(bubble.locator('span')).toHaveText(message);
  await expect(bubble).toBeInViewport({ ratio: 1 });
  expect(
    await bubble
      .locator('span')
      .evaluate((el) => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight))
  ).toBeLessThanOrEqual(3.1);
  await preview('  ');
  await expect(bubble.locator('strong')).toHaveText('MyAgentRoam: MAR Mini Apps');
  await expect(bubble.locator('span')).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event('end-preview')));
  await expect(page.locator('.activity-preview')).toBeVisible();
  await expect(page.locator('[data-bot-preview]')).toHaveCount(0);
});

test('Official Bot prioritizes unread notifications and returns to recent runs after read confirmation', async ({
  page
}) => {
  await page.setViewportSize({ width: 360, height: 680 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let usage = 0;
  await page.route('**/api/me/usage/overview?*', (route) => {
    usage++;
    return route.fulfill({
      json: {
        selected: { requests: '0', unknownRequests: '0' },
        last7Days: { requests: '0', unknownRequests: '0' }
      }
    });
  });
  await loadOfficialBot(page, undefined, 'priority-notifications&one-notification');
  const bot = page.locator('[data-mar-bot]');
  const pet = bot.locator('#pet');
  const badge = bot.locator('#mail');
  await expect(badge).toHaveAttribute('aria-label', 'Unread notifications 2');
  await pet.click();
  const panel = bot.getByRole('region', { name: 'MAR Bot' });
  await expect(panel).toBeInViewport({ ratio: 1 });
  await expect(panel.locator('article button')).toHaveCount(2);
  const first = panel.locator('article button').first();
  await expect(first).toContainText('Urgent workbench notification');
  await first.click();
  await expect(page.locator('output[aria-label="Opened target"]')).toHaveText(
    'urgent-notification'
  );
  await expect(badge).toHaveAttribute('aria-label', 'Unread notifications 2');
  await page.getByText('Confirm notification read').click();
  await expect(badge).toHaveAttribute('aria-label', 'Unread notifications 1');
  await badge.click();
  await expect(panel.locator('article:not(.past) button')).toHaveCount(1);
  await expect(panel.locator('article.past button')).toContainText('Urgent workbench notification');
  await expect(panel.locator('article.past em')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect.poll(() => usage).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event('fixture:read-all')));
  await expect(badge).toBeHidden();
  await pet.press('Enter');
  await expect(panel.locator('nav button').last()).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('.stats')).toContainText('Today');
  expect(usage).toBe(1);
});

test('Official Bot caps the unread count and retains a scrolling history when all items are read', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 540 });
  await loadOfficialBot(page, undefined, 'many-notifications');
  const bot = page.locator('[data-mar-bot]');
  const badge = bot.locator('#mail');
  const panel = bot.locator('#inbox');
  await expect(badge).toHaveAttribute('aria-label', 'Unread notifications 99+');
  await badge.click();
  await expect(badge).toHaveText('!');
  await expect(panel.locator('header b').first()).toHaveText('99+');
  await expect(panel.locator('article button')).toHaveCount(120);
  await expect(panel).toBeInViewport({ ratio: 1 });
  await panel.locator('article button').last().scrollIntoViewIfNeeded();
  await expect(panel.locator('article button').last()).toBeInViewport();
  await page.mouse.click(3, 3);
  await expect(panel).toBeHidden();
  await bot.locator('#pet').press('Enter');
  await expect(panel).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('fixture:read-all')));
  await expect(panel.locator('article.past')).toHaveCount(120);
  await expect(panel.locator('header b').first()).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(badge).toBeHidden();
  await expect(bot.locator('#pet')).toHaveAccessibleName(/View usage/);
});

test('Official Bot shares the unread count across preview, badge and inbox', async ({ page }) => {
  await loadOfficialBot(page, undefined, 'one-notification');
  const bot = page.locator('[data-mar-bot]');
  const mail = bot.locator('#mail');
  await expect(mail).toHaveAttribute('aria-label', 'Unread notifications 1');
  await page.getByRole('button', { name: 'Preview notification' }).click();
  const preview = bot.locator('output button');
  await expect(preview.locator('b')).toHaveText('2');
  await preview.press('Escape');
  await expect(bot.locator('#pet')).toBeFocused();
  await expect(mail).toHaveAttribute('aria-label', 'Unread notifications 2');
  await bot.locator('#pet').press('Enter');
  await expect(bot.locator('#inbox header b').first()).toHaveText('2');
  await expect(bot.locator('output')).toBeHidden();
  await expect(mail).toBeHidden();
});

test('Official Bot dismisses the inbox on the first Escape after switching from a preview', async ({
  page
}) => {
  await loadOfficialBot(page);
  const bot = page.locator('[data-mar-bot]');
  await page.getByRole('button', { name: 'Preview notification' }).click();
  await expect(bot.locator('output .post')).toBeVisible();
  await bot.locator('#pet').press('Enter');
  await expect(bot.locator('#inbox')).toBeVisible();
  await expect(bot.locator('output')).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(bot.locator('#inbox')).toBeHidden();
  await expect(bot.locator('#pet')).toBeFocused();
  await expect(bot.locator('#mail')).toHaveAttribute('aria-label', 'Unread notifications 1');
});

test('Official Bot keeps keyboard navigation in the inbox when its native preview expires', async ({
  page
}) => {
  await loadOfficialBot(page);
  await page.clock.install();
  const bot = page.locator('[data-mar-bot]');
  await page.getByRole('button', { name: 'Preview notification' }).click();
  await expect(bot.locator('output .post')).toBeVisible();
  await bot.locator('#pet').press('Enter');
  const row = bot.locator('article button').first();
  await row.focus();
  await expect(row).toBeFocused();
  await page.clock.fastForward(8500);
  await expect(page.locator('[data-bot-preview]')).toHaveCount(0);
  await expect(row).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(bot.locator('#pet')).toBeFocused();
});

test('Official Bot ignores the old preview button after replacement and opens only the latest one', async ({
  page
}) => {
  await loadOfficialBot(page);
  const trigger = page.getByRole('button', { name: 'Preview notification' });
  await trigger.click();
  const bubble = page.locator('[data-mar-bot] output button');
  await expect(bubble).toBeVisible();
  const old = await bubble.elementHandle();
  await trigger.evaluate((button) => (button as HTMLButtonElement).click());
  await expect(page.locator('.activity-preview li')).toHaveAttribute(
    'data-notification-id',
    'next-preview'
  );
  await old!.evaluate((button) => (button as HTMLButtonElement).click());
  const target = page.locator('output[aria-label="Opened target"]');
  await expect(target).toHaveText('');
  await bubble.click();
  await expect(target).toHaveText('next-preview');
});

test('Official Bot survives the activity center leaving the page during a preview', async ({
  page
}) => {
  await loadOfficialBot(page);
  const bot = page.locator('[data-mar-bot]');
  await page.getByRole('button', { name: 'Preview notification' }).click();
  await expect(bot.locator('output .post')).toBeVisible();
  await page.locator('.workbench-activity-center').evaluate((element) => element.remove());
  await expect(bot.locator('#mail')).toBeVisible({ timeout: 1500 });
  await expect(bot.locator('output')).toBeHidden();
});

test('Official Bot keeps the focused notification across read confirmations', async ({ page }) => {
  await loadOfficialBot(page, undefined, 'priority-notifications&one-notification');
  const bot = page.locator('[data-mar-bot]');
  await bot.locator('#mail').click();
  const buttons = bot.locator('article button');
  await expect(buttons).toHaveCount(2);
  await buttons.last().focus();
  await page
    .getByText('Confirm notification read')
    .evaluate((button) => (button as HTMLButtonElement).click());
  await expect(bot.locator('article.past')).toHaveCount(1);
  await expect(buttons.first()).toBeFocused({ timeout: 1200 });
  await page.evaluate(() => window.dispatchEvent(new Event('fixture:read-all')));
  await expect(bot.locator('article.past')).toHaveCount(2);
  await expect(buttons.first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(bot.locator('#inbox')).toBeHidden();
  await expect(bot.locator('#pet')).toBeFocused();
});

test('Official Bot releases preview actions on unload without disabling the native notification', async ({
  page
}) => {
  await loadOfficialBot(page);
  await page.getByRole('button', { name: 'Preview notification' }).click();
  const link = page.locator('[data-mar-bot] output .post');
  await expect(link).toBeVisible();
  const previous = await link.elementHandle();
  await page.evaluate(() => window.dispatchEvent(new Event('end-preview')));
  const native = page.locator('.activity-preview .workbench-notification-message');
  await expect(native).toBeVisible();
  await previous!.evaluate((button) => (button as HTMLButtonElement).click());
  await expect(page.locator('output[aria-label="Opened target"]')).toHaveText('', {
    timeout: 1000
  });
  await native.click();
  await expect(page.locator('output[aria-label="Opened target"]')).toHaveText('run-preview');
});

for (const width of [1100, 390]) {
  test(`Preview stack keeps unread items after dismissal at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&empty-activity&stack`);
    const send = async (name: string) =>
      page
        .getByRole('button', { name, exact: true })
        .evaluate((button: HTMLButtonElement) => button.click());
    const rows = page.locator('.activity-preview .preview-row:not([inert]) li:visible');
    const count = page.locator('.activity-entry-count');
    await send('Batch previews');
    await expect(count).toHaveText('2');
    await expect(rows).toHaveCount(width === 390 ? 1 : 2);
    await expect(rows.last()).toHaveAttribute('data-notification-id', 'preview-1');
    await send('Ordinary preview');
    await expect(rows.last()).toHaveAttribute('data-notification-id', 'preview-2');
    await expect(rows.last()).toHaveAttribute('data-notification-id', 'preview-1', {
      timeout: 10000
    });
    if (width === 390) {
      const box = (await page.locator('.activity-preview').boundingBox())!;
      if (page.context().browser()?.browserType().name() === 'chromium') {
        const touch = await page.context().newCDPSession(page);
        for (const [type, x] of [
          ['touchStart', 240],
          ['touchMove', 185],
          ['touchMove', 50],
          ['touchEnd', 0]
        ] as const) {
          await touch.send('Input.dispatchTouchEvent', {
            type,
            touchPoints: x ? [{ x, y: box.y + 27 }] : []
          });
        }
      } else {
        await page.mouse.move(240, box.y + 27);
        await page.mouse.down();
        await page.mouse.move(50, box.y + 27, { steps: 5 });
        await page.mouse.up();
      }
      await expect(page.locator('output[aria-label="Opened target"]')).toBeEmpty();
    } else {
      await page.setViewportSize({ width, height: 140 });
      await expect(rows).toHaveCount(1);
      await page.mouse.click(990, 100);
      await expect(rows.first()).toHaveAttribute('data-notification-id', 'preview-1');
      await rows.first().getByRole('button', { name: 'Close notification preview' }).click();
    }
    await expect(rows.first()).toHaveAttribute('data-notification-id', 'preview-0');
    await rows.first().getByRole('button', { name: 'Close notification preview' }).press('Enter');
    await expect(rows).toHaveCount(0);
    await expect(page.locator('.activity-center-trigger')).toBeFocused();
    await expect(count).toHaveText('3');
    await page.setViewportSize({ width, height: 700 });
    await page.locator('.activity-center-trigger').click();
    await expect(page.locator('.workbench-activity-panel li.unread')).toHaveCount(3);
  });
}

test('Preview stack resumes after the panel closes and clears on confirmed read', async ({
  page
}) => {
  await page.setViewportSize({ width: 1100, height: 720 });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&empty-activity&stack`);
  const trigger = page.locator('.activity-center-trigger');
  const rows = page.locator('.activity-preview li:visible');
  for (const name of ['Urgent preview', 'Batch previews', 'Approval preview']) {
    await page
      .getByRole('button', { name, exact: true })
      .evaluate((button: HTMLButtonElement) => button.click());
  }
  await expect(rows).toHaveCount(4);
  await expect(rows).toHaveText([/发布检查/, /设计评审/, /整理文档/, /更新依赖/]);
  const cards = page.locator('.activity-preview .preview-row:not([inert])');
  await expect(cards.first()).toHaveCSS('border-radius', '12px');
  await expect
    .poll(() =>
      cards.evaluateAll(
        (nodes) => nodes[1]!.getBoundingClientRect().top - nodes[0]!.getBoundingClientRect().bottom
      )
    )
    .toBeGreaterThanOrEqual(8);
  await page.setViewportSize({ width: 1100, height: 265 });
  await expect(rows).toHaveText([/设计评审/, /整理文档/, /更新依赖/]);
  await page.setViewportSize({ width: 1100, height: 720 });
  await expect(rows).toHaveCount(4);
  await trigger.click();
  await expect(rows).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(rows).toHaveCount(4);
  const close = rows.nth(1).getByRole('button', { name: 'Close notification preview' });
  await close.press('Escape');
  await expect(rows).toHaveText([/发布检查/, /整理文档/, /更新依赖/]);
  await expect(rows).toHaveCount(3);
  await expect(close).toBeFocused();
  await page.setViewportSize({ width: 1100, height: 210 });
  await expect(rows).toHaveText([/整理文档/, /更新依赖/]);
  await rows.last().getByRole('button', { name: 'Close notification preview' }).click();
  await expect(rows).toHaveText([/发布检查/, /整理文档/]);
  await page.setViewportSize({ width: 1100, height: 720 });
  await trigger.click();
  await page.locator('.workbench-notification-mark-all').click();
  await expect(page.locator('.activity-entry-count')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('.workbench-activity-panel:visible')).toHaveCount(0);
  await expect(rows).toHaveCount(0);
});

test('Appending a preview only shifts existing cards when space runs out', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 720 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(`${fixture.url}workbench-mobile-drawer.html?locale=en-US&empty-activity&stack`);
  const send = async (name: string) =>
    page
      .getByRole('button', { name, exact: true })
      .evaluate((button: HTMLButtonElement) => button.click());
  const cards = page.locator('.activity-preview .preview-row:not([inert])');
  await send('Urgent preview');
  await expect(cards).toHaveCount(1);
  await send('Approval preview');
  await expect(cards).toHaveCount(2);
  expect(await cards.first().evaluate((row) => row.getAnimations().length)).toBe(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await send('Batch previews');
  await expect(cards).toHaveCount(4);
  expect(await cards.last().evaluate((row) => row.getAnimations().length)).toBe(0);
});

test('Keyboard dismissal keeps the next visible preview focused when older cards return', async ({
  page
}) => {
  await page.setViewportSize({ width: 1100, height: 210 });
  await page.goto(fixture.url + 'workbench-mobile-drawer.html?locale=en-US&empty-activity&stack');
  for (const name of ['Urgent preview', 'Batch previews']) {
    await page
      .getByRole('button', { name, exact: true })
      .evaluate((button: HTMLButtonElement) => button.click());
  }
  const rows = page.locator('.activity-preview .preview-row:not([inert]) li');
  await expect(rows).toHaveText([/设计评审/, /整理文档/]);
  const close = { name: 'Close notification preview' };
  await rows.first().getByRole('button', close).press('Enter');
  await expect(rows).toHaveText([/发布检查/, /整理文档/]);
  await expect(rows.last().getByRole('button', close)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(rows).toHaveText([/发布检查/]);
  await expect(rows.first().getByRole('button', close)).toBeFocused();
});

for (const key of ['Enter', 'Escape']) {
  test('Holding ' + key + ' dismisses only one preview', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 720 });
    await page.goto(fixture.url + 'workbench-mobile-drawer.html?locale=en-US&empty-activity&stack');
    await page.getByRole('button', { name: 'Batch previews' }).click();
    const rows = page.locator('.activity-preview .preview-row:not([inert]) li');
    await expect(rows).toHaveCount(2);
    await rows.last().getByRole('button', { name: 'Close notification preview' }).focus();
    await page.keyboard.down(key);
    await expect(rows).toHaveCount(1);
    await page.keyboard.down(key);
    await page.keyboard.up(key);
    await expect(rows).toHaveText([/设计评审/]);
    await page.keyboard.down(key);
    await expect(rows).toHaveCount(0);
    await page.keyboard.down(key);
    await page.keyboard.up(key);
    await expect(page.locator('.activity-center-trigger')).toHaveAttribute(
      'aria-expanded',
      'false'
    );
  });
}
