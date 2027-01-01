import { expect, test, type Locator, type Page } from '@playwright/test';
import { serializeComposerTag } from '../../packages/protocol/src/composer-tags.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
import type { WorkspaceQueueItem } from '../../packages/web-core/src/model/workbench.js';

type UtilityQueue = {
  items: () => WorkspaceQueueItem[];
  replace: (items: WorkspaceQueueItem[]) => void;
};

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture([
    'test/e2e/support/visual-alignment.html',
    'test/e2e/support/icon-system.html',
    'test/e2e/support/workbench-style.html'
  ]);
});
test.afterAll(async () => {
  await fixture?.close();
});

// @test-covers packages/web-core/src/view/composer/ComposerQueue.vue
test('Queue grip opens reorder commands for its own row', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&queue-count=3`);
  await expect(page.getByRole('button', { name: 'Sort', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Reorder queue item 1', exact: true }).click();
  const menu = page.getByRole('menu', { name: 'Queue 1' });
  await expect(menu.getByRole('menuitem', { name: 'Move to top' })).toBeDisabled();
  await expect(menu.getByRole('menuitem', { name: 'Move up' })).toBeDisabled();
  const moveDown = menu.getByRole('menuitem', { name: 'Move down' });
  await expect(moveDown).toBeEnabled();
  await expect(moveDown).toBeFocused();
  await expect(menu).toBeVisible();
  await expect(menu).not.toHaveAttribute('data-point');
  await expect(menu).not.toHaveAttribute('data-arrow');
  await expect(page.getByTestId('events')).toHaveText('');
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  await expect(page.getByTestId('events')).toHaveText('drag:queue-one|reorder:queue-2');
});

test('Queue sorting closes when the grip scrolls out of the list', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&queue-count=12`);
  const list = page.locator('.composer-work-list');
  const grip = page.getByRole('button', { name: 'Reorder queue item 1', exact: true });
  await grip.click();
  const menu = page.getByRole('menu', { name: 'Queue 1' });
  await expect(menu).toBeVisible();

  await list.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(grip).not.toBeInViewport();
  await expect(menu).toBeHidden();
  await expect(page.getByTestId('events')).toHaveText('');
});

// @test-covers packages/web-core/src/view/composer/ComposerQueue.vue
test('Mobile Back dismisses selected queue sorting without reordering or removing work', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&queue-count=3`);
  const queueItems = page.locator('.composer-queue .queue-item');
  const initialItems = await queueItems.allTextContents();
  const initialHistoryLength = await page.evaluate(() => history.length);
  await page.getByRole('button', { name: 'Reorder queue item 2', exact: true }).click();
  const menu = page.getByRole('menu', { name: 'Queue 2' });
  await expect(menu).toBeVisible();
  await expect.poll(() => page.evaluate(() => history.length)).toBe(initialHistoryLength + 1);

  await page.evaluate(() => history.back());

  await expect(menu).toBeHidden();
  await expect(queueItems).toHaveCount(3);
  await expect(page.getByTestId('events')).toHaveText('');
  expect(await queueItems.allTextContents()).toEqual(initialItems);
});

test.describe('Queue on a touch screen', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  // @test-covers packages/web-core/src/view/composer/ComposerQueue.vue
  test('Tapping the last queue grip moves that item straight to the top', async ({
    page
  }, testInfo) => {
    await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&queue-count=3`);
    await page.getByRole('button', { name: 'Reorder queue item 3', exact: true }).tap();
    const menu = page.getByRole('menu', { name: 'Queue 3' });
    await expect(menu.getByRole('menuitem')).toHaveText(['Move to top', 'Move up', 'Move down']);
    const moveToTop = menu.getByRole('menuitem', { name: 'Move to top' });
    await expect(moveToTop).toBeFocused();
    await expect(page.getByTestId('events')).toHaveText('');
    await expect(menu).toHaveCSS('opacity', '1');
    const queueBounds = (await page.locator('.composer-queue').boundingBox())!;
    const menuBounds = (await menu.boundingBox())!;
    const screenshotY = Math.max(0, Math.floor(Math.min(queueBounds.y, menuBounds.y) - 12));
    const screenshotBottom = Math.min(844, Math.ceil(queueBounds.y + queueBounds.height + 12));
    await page.screenshot({
      path: testInfo.outputPath('queue-mobile-sort-menu.png'),
      clip: { x: 0, y: screenshotY, width: 390, height: screenshotBottom - screenshotY }
    });
    await moveToTop.tap();
    await expect(menu).toBeHidden();
    await expect(page.getByTestId('events')).toHaveText('drag:queue-3|reorder:queue-one');
  });

  // @test-covers packages/web-core/src/view/composer/ComposerQueue.vue
  test('Queue row long-press and touch contextmenu do not open sorting actions', async ({
    page
  }) => {
    await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&queue-count=3`);
    await page.clock.install();
    const row = page.locator('.composer-queue .queue-item').first();
    await row.dispatchEvent('pointerdown', {
      pointerType: 'touch',
      pointerId: 42,
      isPrimary: true,
      button: 0,
      clientX: 24,
      clientY: 24
    });
    await page.clock.runFor(600);
    const wasPrevented = await row.evaluate((element) => {
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    });
    expect(wasPrevented).toBe(false);
    await expect(page.getByRole('menu', { name: /^Queue [1-3]$/u })).toHaveCount(0);
    await row.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = row.getByRole('textbox');
    await expect(editor).toBeVisible();
    expect(
      await row.evaluate((element) =>
        getComputedStyle(element).getPropertyValue('-webkit-touch-callout')
      )
    ).not.toBe('none');
    await editor.fill('Queue text stays selectable');
    await editor.press('Control+a');
    expect(
      await editor.evaluate((element: HTMLTextAreaElement) =>
        element.value.slice(element.selectionStart, element.selectionEnd)
      )
    ).toBe('Queue text stays selectable');
  });

  test('Queue sorting closes when its selected target disappears', async ({ page }) => {
    await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&queue-count=3`);
    await page.getByRole('button', { name: 'Reorder queue item 2', exact: true }).tap();
    const menu = page.getByRole('menu', { name: 'Queue 2' });
    await expect(menu).toBeVisible();
    await page.evaluate(() => {
      const queue = (
        window as unknown as {
          utilityQueue: {
            items(): { queueItemId: string }[];
            replace(items: { queueItemId: string }[]): void;
          };
        }
      ).utilityQueue;
      queue.replace(queue.items().filter((item) => item.queueItemId !== 'queue-2'));
    });
    await expect(menu).toBeHidden();
    await expect(page.getByTestId('events')).toHaveText('');
  });
});

// @test-covers packages/web-core/src/view/composer/ComposerQueue.vue
test('Queue editing permits mouse text selection while the drag handle still reorders', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&queue-count=3`);
  const rows = page.locator('.composer-queue .queue-item');
  const row = rows.first();
  await row.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = row.getByRole('textbox');
  await editor.fill('Select this part of the message\nLeave the second line alone');
  await editor.scrollIntoViewIfNeeded();
  const { x, y, width } = (await editor.boundingBox())!;
  await page.mouse.move(x + 8, y + 12);
  await page.mouse.down();
  await page.mouse.move(x + Math.min(300, width - 10), y + 12, { steps: 10 });
  await page.mouse.up();

  const selected = await editor.evaluate((element: HTMLTextAreaElement) =>
    element.value.slice(element.selectionStart, element.selectionEnd)
  );
  expect(selected).toContain('this part of the message');
  expect(selected).not.toContain('\n');
  const events = page.getByTestId('events');
  await expect(events).toHaveText('edit');
  await expect(page.locator('.composer-queue [data-drop-edge]')).toHaveCount(0);

  await row.getByText('Queue 1', { exact: true }).dragTo(rows.last());
  await expect(events).toHaveText('edit');

  await page.setViewportSize({ width: 700, height: 844 });
  const last = rows.last();
  await last.scrollIntoViewIfNeeded();
  const grip = row.locator('.queue-drag');
  await grip.hover();
  const gripBounds = (await grip.boundingBox())!;
  const target = (await last.boundingBox())!;
  const gripX = gripBounds.x + gripBounds.width / 2;
  const gripY = gripBounds.y + gripBounds.height / 2;
  const dropX = target.x + target.width / 2;
  // Hovering the grip can scroll the last row partly below the mobile queue viewport.
  const list = (await page.locator('.composer-work-list').boundingBox())!;
  const visibleBottom = Math.min(target.y + target.height, list.y + list.height);
  expect(visibleBottom).toBeGreaterThan(target.y);
  const dropY = (target.y + visibleBottom) / 2;
  await page.mouse.down();
  // Cross the native drag threshold before moving into the destination row.
  await page.mouse.move(gripX + 16, gripY, { steps: 3 });
  await page.mouse.move(dropX, dropY, { steps: 6 });
  await page.mouse.move(dropX + 1, dropY);
  await expect(last).toHaveAttribute('data-drop-edge', 'after');
  await page.mouse.up();
  await expect(events).toHaveText('edit|drag:queue-one|reorder:queue-3');
  await expect(page.getByRole('menu', { name: 'Queue 1' })).toBeHidden();
});

// @test-covers packages/web-core/src/view/composer/ComposerAttachments.vue
test('Direct upload progress leaves room for the file name and removal action', async ({
  page
}) => {
  await page.goto(
    `${fixture.url}visual-alignment.html?utility-interaction&composer-layout&upload=direct&theme=dark`
  );
  const list = page.locator('.composer-attachments');
  await expect(list).toContainText('Peer-to-peer connection · Uploading 50%');
  await expect(list).toContainText('14 B');
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    const name = list.locator('.attachment-name');
    await expect(name).toContainText('project-report');
    expect((await name.boundingBox())!.width).toBeGreaterThan(72);
    await expect(list.locator('.composer-attachment-remove')).toBeInViewport({ ratio: 1 });
    expect(await list.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
});

for (const [upload, width, scale, status] of [
  ['direct', 480, 150, 'Uploading 50%'],
  ['direct', 550, 200, 'Uploading 50%'],
  ['direct', 320, 200, 'Uploading 50%'],
  ['failed', 320, 200, 'Upload failed'],
  ['completed', 320, 200, 'Uploaded']
] as const) {
  test(`Attachment names remain readable (${upload}) at ${scale}% in a ${width}px Composer`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      `${fixture.url}visual-alignment.html?utility-interaction&composer-layout&upload=${upload}&theme=dark`
    );
    const list = page.locator('.composer-attachments');
    await expect(list).toContainText(status);
    if (upload === 'completed') await expect(list).toContainText('1023.99 KB');
    await page.evaluate((value) => {
      document.documentElement.style.fontSize = `${value}%`;
    }, scale);
    const name = list.locator('.attachment-name');
    const remove = list.locator('.composer-attachment-remove');
    await expect(remove).toBeInViewport({ ratio: 1 });
    expect((await name.boundingBox())!.width).toBeGreaterThan(72);
    expect(await list.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    const size = list.locator('.attachment-size');
    const feedback = list.getByText(status, { exact: upload === 'completed' });
    const bounds = (await size.boundingBox())!;
    expect((await feedback.boundingBox())!.y).toBeGreaterThanOrEqual(bounds.y + bounds.height);
    if (upload !== 'failed') await expect(feedback).toBeInViewport({ ratio: 1 });
    else {
      await list.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(feedback).toBeInViewport();
      expect(
        await feedback.evaluate(
          (el) =>
            el.getBoundingClientRect().bottom -
            el.closest('.composer-attachments')!.getBoundingClientRect().bottom
        )
      ).toBeLessThanOrEqual(1);
    }
  });
}

test('Zoomed queue keeps its text and last action reachable without scrolling the page', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto(
    `${fixture.url}visual-alignment.html?utility-interaction&composer-layout&upload=completed`
  );
  const list = page.locator('.composer-work-list');
  const row = list.locator('.queue-item');
  const content = row.locator('.queue-item-content');
  const remove = row.getByRole('button', { name: 'Remove', exact: true });
  await expect(remove).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });
  expect((await content.boundingBox())!.width).toBeGreaterThan(48);
  await expect(list).toHaveCSS('overflow-x', 'auto');
  await row.getByRole('button', { name: 'Edit', exact: true }).focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(remove).toBeFocused();
  await expect(remove).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  const editor = row.getByRole('textbox');
  await expect(editor).toBeInViewport({ ratio: 1 });
  await editor.fill('Revised');
  await page.keyboard.press('Tab');
  const save = row.getByRole('button', { name: 'Save', exact: true });
  await expect(save).toBeFocused();
  await expect(save).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Enter');
  await expect(content).toHaveText('Revised');
});

test('Attachment names reveal full text only while clipped', async ({ page }) => {
  await page.clock.install();
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto(
    `${fixture.url}visual-alignment.html?utility-interaction&composer-layout&upload=direct`
  );
  const name = page.locator('.composer-attachments .attachment-name');
  const hint = page.getByRole('tooltip');
  await name.hover();
  await page.clock.fastForward(500);
  await expect(hint).toHaveText('project-report-very-long-file-name.svg');
  await expect(name).not.toHaveAttribute('aria-describedby');
  await page.mouse.move(0, 0);
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(hint).toHaveCount(0);
  expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await name.hover();
  await page.clock.fastForward(500);
  await expect(hint).toHaveCount(0);
});

test('Long attachment failures keep the file name and removal action visible', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto(
    `${fixture.url}visual-alignment.html?utility-interaction&composer-layout&upload=failed&theme=dark`
  );
  const list = page.locator('.composer-attachments');
  const failure = list.getByRole('alert');
  await expect(failure).toHaveText('Upload failed');
  await failure.hover();
  await expect(page.getByRole('tooltip')).toContainText('UPLOAD_REJECTED_' + 'X'.repeat(60));
  await expect(list.locator('.attachment-name')).toBeVisible();
  await expect(list.locator('.composer-attachment-remove')).toBeInViewport({ ratio: 1 });
  expect(await list.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('Composer attachment thumbnails distinguish hover from keyboard focus', async ({ page }) => {
  await page.goto(`${fixture.url}icon-system.html?attachment-icons&attachment-preview&theme=light`);
  const preview = page.locator('.composer-attachment-preview');
  await preview.hover();
  await expect(preview).toHaveCSS('outline-color', 'rgb(94, 115, 143)');
  await expect(preview).toHaveCSS('outline-style', 'solid');
  await expect(preview).toHaveCSS('outline-width', '1px');
  await page.keyboard.press('Tab');
  await expect(preview).toBeFocused();
  await expect(preview).toHaveCSS('outline-color', 'rgb(23, 78, 158)');
  await expect(preview).toHaveCSS('outline-style', 'solid');
  await expect(preview).toHaveCSS('outline-width', '2px');
});

async function palette(page: Page) {
  return page.evaluate(() => {
    const probe = document.createElement('span');
    document.body.append(probe);
    const resolve = (token: string) => {
      probe.style.color = `var(${token})`;
      return getComputedStyle(probe).color;
    };
    const colors = {
      primary: resolve('--mar-text-primary'),
      secondary: resolve('--mar-text-secondary'),
      muted: resolve('--mar-text-muted'),
      drop: resolve('--mar-drop-indicator'),
      activity: resolve('--mar-palette-blue-activity'),
      inputBorder: resolve('--mar-input-border'),
      inputBorderHover: resolve('--mar-input-border-hover'),
      inputBorderFocus: resolve('--mar-input-border-focus'),
      focus: resolve('--mar-control-focus'),
      actionHover: resolve('--mar-action-hover-overlay'),
      overlayHover: resolve('--mar-ui-overlay-row-hover'),
      selected: resolve('--mar-fill-selection')
    };
    probe.remove();
    return colors;
  });
}

async function customPalette(page: Page) {
  await page.locator('html').evaluate((element) => {
    for (const [token, value] of Object.entries({
      '--mar-ui-text-primary': '#d6dfc9',
      '--mar-ui-text-secondary': '#8295a4',
      '--mar-ui-text-muted': '#778998',
      '--mar-conversation-activity-fg': '#9672d1',
      '--mar-ui-control-focus': '#af79d0',
      '--mar-ui-action-hover-overlay': '#4d627340',
      '--mar-ui-fill-row-hover': '#25334280',
      '--mar-ui-fill-selection': '#35475a'
    }))
      element.style.setProperty(token, value);
  });
  return palette(page);
}

async function checkUtility(
  page: Page,
  control: Locator,
  colors: Awaited<ReturnType<typeof palette>>,
  inline = false,
  radius = (page.viewportSize()?.width ?? 1280) < 768 ? '8px' : '6px'
) {
  await control.hover();
  await expect(control).toHaveCSS('color', colors.primary);
  const hoverBackground = inline ? 'rgba(0, 0, 0, 0)' : colors.actionHover;
  await expect(control).toHaveCSS('background-color', hoverBackground);
  if (!inline) await expect(control).toHaveCSS('border-radius', radius);
  await expect(control).toHaveCSS('transform', 'none');
  await control.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(control).toBeFocused();
  await expect(control).toHaveCSS('outline-style', 'solid');
  await expect(control).toHaveCSS('outline-width', '2px');
  await expect(control).toHaveCSS('outline-color', colors.focus);
  await expect(control).toHaveCSS('background-color', hoverBackground);
}

for (const theme of ['light', 'dark', 'custom']) {
  test(`Queue drag shows its insertion edge and clears it after dropping or leaving in ${theme}`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.goto(
      `${fixture.url}visual-alignment.html?utility-interaction&queue-count=3&theme=${theme === 'light' ? 'daylight' : 'dark'}`
    );
    const colors = theme === 'custom' ? await customPalette(page) : await palette(page);
    expect(colors.drop).toBe(colors.activity);
    expect(colors.drop).not.toBe(colors.focus);
    const rows = page.locator('.composer-queue .queue-item');
    const marker = page.locator('.composer-queue [data-drop-edge]');
    const events = page.getByTestId('events');
    const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
    const drag = (index: number, type: string) => {
      const row = rows.nth(index);
      const target = type === 'dragstart' || type === 'dragend' ? row.locator('.queue-drag') : row;
      return target.dispatchEvent(type, { dataTransfer });
    };

    async function expectMarker(index: number, edge: 'before' | 'after') {
      const row = rows.nth(index);
      await expect(marker).toHaveCount(1);
      await expect(row).toHaveAttribute('data-drop-edge', edge);
      const line = await row.evaluate((element) => {
        const style = getComputedStyle(element, '::after');
        return {
          content: style.content,
          width: parseFloat(style.width),
          height: style.borderTopWidth,
          color: style.borderTopColor,
          top: parseFloat(style.top),
          rowHeight: element.clientHeight
        };
      });
      expect(line.content).not.toBe('none');
      expect(line.width).toBeCloseTo((await row.boundingBox())!.width, 0);
      expect(line.height).toBe('1px');
      expect(line.color).toBe(colors.drop);
      expect(line.top).toBeCloseTo(edge === 'before' ? 0 : line.rowHeight - 1, 0);
    }

    await drag(2, 'dragstart');
    await drag(0, 'dragover');
    await expectMarker(0, 'before');
    await rows
      .nth(0)
      .locator('p')
      .dispatchEvent('dragleave', {
        dataTransfer,
        relatedTarget: await rows.nth(0).locator('button').first().elementHandle()
      });
    await expectMarker(0, 'before');
    await drag(1, 'dragover');
    await expectMarker(1, 'before');
    await drag(2, 'dragover');
    await expect(marker).toHaveCount(0);
    await drag(0, 'dragover');
    await expectMarker(0, 'before');
    await drag(0, 'dragleave');
    await expect(marker).toHaveCount(0);
    await drag(0, 'dragover');
    await expectMarker(0, 'before');
    await drag(2, 'dragend');
    await expect(marker).toHaveCount(0);
    await drag(0, 'dragover');
    await drag(0, 'drop');
    await expect(marker).toHaveCount(0);
    await expect(events).toBeEmpty();

    await drag(0, 'dragstart');
    await drag(2, 'dragover');
    await expectMarker(2, 'after');
    await drag(2, 'drop');
    await expect(marker).toHaveCount(0);
    await expect(events).toHaveText('drag:queue-one|reorder:queue-3');
  });
}

test('Long mobile queue drafts keep Save visible below pinned content', async ({
  browser,
  browserName
}) => {
  const page = await browser.newPage({
    viewport: { width: 320, height: 568 },
    isMobile: browserName !== 'firefox',
    hasTouch: true
  });
  try {
    for (const paused of [false, true]) {
      await page.goto(
        fixture.url +
          'visual-alignment.html?utility-interaction&work-item-editing' +
          (paused ? '&queue-paused' : '')
      );
      const queue = page.locator('.composer-queue');
      await expect(queue.locator('.composer-queue-paused')).toHaveCount(paused ? 1 : 0);
      const row = queue.locator('.queue-item');
      if (paused) {
        const source = serializeComposerTag('mar_session_origin', {
          sessionId: 'source-session',
          name: 'Reviewer',
          relation: 'other'
        });
        await page.evaluate((tag) => {
          const data = (window as unknown as { utilityQueue: UtilityQueue }).utilityQueue;
          data.replace([{ ...data.items()[0]!, content: 'Draft\n' + tag }]);
        }, source);
        await expect(row.locator('small')).toContainText('Reviewer');
      }
      await row.getByRole('button', { name: 'Edit', exact: true }).tap();
      const input = row.getByRole('textbox');
      const text = 'Long draft '.repeat(30).trim();
      await input.fill(text);
      await input.tap();
      await expect(input).toHaveCSS('overflow-y', 'auto');
      await expect(input).toBeInViewport({ ratio: 1 });
      if (paused) await expect(row.locator('small')).toBeInViewport({ ratio: 1 });
      const actions = row.locator('.queue-item-actions');
      await expect(actions).toBeInViewport({ ratio: 1 });
      const editor = (await input.boundingBox())!;
      const buttons = (await actions.boundingBox())!;
      expect(buttons.height).toBeGreaterThanOrEqual(28);
      const label = (await row.locator('.work-item-kind').boundingBox())!;
      expect(editor.x).toBeGreaterThanOrEqual(label.x + label.width);
      expect(editor.x + editor.width).toBeLessThanOrEqual(buttons.x);
      expect(editor.width).toBeGreaterThan((await row.boundingBox())!.width / 3);
      expect(editor.y).toBeLessThan(buttons.y + buttons.height);
      expect(editor.y + editor.height).toBeGreaterThan(buttons.y);
      await expect(input).toHaveCSS('font-size', '11px');
      expect((await queue.boundingBox())!.height).toBeLessThanOrEqual(120);
      await row.getByRole('button', { name: 'Save', exact: true }).tap();
      await expect(row.locator('.work-item-content')).toHaveText(text);
      if (paused) {
        await page.setViewportSize({ width: 915, height: 412 });
        await row.getByRole('button', { name: 'Edit', exact: true }).tap();
        await expect(input).toHaveCSS('font-size', '12px');
        await expect(input).toHaveValue(text);
      }
    }
  } finally {
    await page.close();
  }
});

for (const width of [1280, 390]) {
  test(`Queue keeps a quoted message compact and edits only its body at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      `${fixture.url}visual-alignment.html?utility-interaction&theme=${width === 390 ? 'dark' : 'daylight'}`
    );
    const row = page.locator('.queue-item');
    await expect(row).toBeVisible();
    const height = await row.evaluate((element) => element.getBoundingClientRect().height);
    const body = 'Include this in the next change';
    const quote = 'Original reply, first line\nOriginal reply, second line';
    const references = serializeComposerTag('mar_references', {
      references: [
        {
          type: 'quote',
          id: 'quote-queue',
          source: 'assistant',
          messageId: 'reply-1',
          label: 'Reply excerpt',
          text: quote
        }
      ]
    });
    await page.evaluate((content) => {
      const queue = (window as unknown as { utilityQueue: UtilityQueue }).utilityQueue;
      queue.replace([{ ...queue.items()[0]!, content }]);
    }, `${body}\n${references}`);
    await expect(row.locator('.work-item-content')).toHaveText(body);
    await expect(row.locator('.message-reference-tag')).toHaveCount(0);
    expect(await row.evaluate((element) => element.getBoundingClientRect().height)).toBeCloseTo(
      height,
      1
    );
    await row.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(row.getByRole('textbox')).toHaveValue(body);
    await expect(row.locator('.message-reference-tag')).toHaveCount(0);
    const editedBody = 'Update the next change';
    await row.getByRole('textbox').fill(editedBody);
    await row.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(row.locator('.work-item-content')).toHaveText(editedBody);
    await expect(row.locator('.message-reference-tag')).toHaveCount(0);
    const savedContent = await page.evaluate(
      () => (window as unknown as { utilityQueue: UtilityQueue }).utilityQueue.items()[0]!.content
    );
    expect(savedContent).toBe(`${editedBody}\n${references}`);
  });

  test(`New queue items scroll only the pending work list to the end at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&queue-count=8`);
    const list = page.locator('.composer-work-list');
    const rows = list.locator('.queue-item');
    await expect(rows).toHaveCount(8);
    await page.evaluate(() => document.fonts.ready);
    expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
      true
    );
    const focused = page.getByTestId('native');
    await focused.focus();
    const outerScroll = await page.evaluate(() => window.scrollY);
    const initial = await page.evaluate(() =>
      (window as unknown as { utilityQueue: UtilityQueue }).utilityQueue.items()
    );
    const replace = (items: WorkspaceQueueItem[]) =>
      page.evaluate(
        (snapshot) =>
          (window as unknown as { utilityQueue: UtilityQueue }).utilityQueue.replace(snapshot),
        items
      );
    const newest = {
      ...initial[0]!,
      queueItemId: 'new-queue-item',
      clientMessageId: 'new-client-message',
      content: 'New pending message'
    };
    await list.evaluate((element) => (element.scrollTop = 0));
    await replace([...initial, newest]);
    await expect(rows).toHaveCount(9);
    await expect(rows.last()).toHaveAttribute('data-queue-item-id', newest.queueItemId);
    await expect
      .poll(() =>
        list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
      )
      .toBeLessThanOrEqual(1);
    await expect(focused).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(outerScroll);

    await list.evaluate((element) => (element.scrollTop = 0));
    await replace([...initial.slice(1), newest, { ...newest, queueItemId: 'next-queue-item' }]);
    await expect(rows.last()).toHaveAttribute('data-queue-item-id', 'next-queue-item');
    await expect
      .poll(() =>
        list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
      )
      .toBeLessThanOrEqual(1);
    await expect(focused).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(outerScroll);
  });

  test(`Goal stays above the scrolling queue and input tags follow attachments at ${width}px`, async ({
    browser
  }, testInfo) => {
    const context = await browser.newContext({
      viewport: { width, height: 844 },
      isMobile: width < 768,
      hasTouch: width < 768
    });
    try {
      const page = await context.newPage();
      for (const theme of ['dark', 'daylight']) {
        await page.goto(
          `${fixture.url}visual-alignment.html?utility-interaction&composer-layout&work-item-editing&queue-count=8&theme=${theme}`
        );
        const composer = page.locator('.composer-shell');
        const queue = composer.locator('.composer-queue');
        const goal = queue.locator('.goal-card');
        const list = queue.locator('.composer-work-list');
        if (width < 768)
          await expect
            .poll(() =>
              page
                .locator('.composer-host')
                .evaluate((element) => element.getBoundingClientRect().height)
            )
            .toBeGreaterThan(0);
        await expect(list.locator('.queue-item')).toHaveCount(8);
        await expect(list.locator('.goal-card')).toHaveCount(0);
        await expect(queue.locator('.composer-queue-heading')).toHaveCount(0);
        await expect(goal).toHaveCSS('border-top-width', '0px');
        await expect(goal).toHaveCSS('border-bottom-width', '0px');
        await expect(list).toHaveCSS('border-top-width', '0px');
        await expect(list.locator('ol')).toHaveCSS('border-top-width', '0px');
        await expect(list.locator('.queue-item').first()).toHaveCSS('border-top-width', '1px');
        await expect(list.locator('.queue-item').nth(1)).toHaveCSS('border-top-width', '0px');
        await expect(queue).toHaveCSS('border-bottom-width', '0px');
        const divider = await list.evaluate((el) => {
          const bottom = getComputedStyle(el, '::after');
          const inner = getComputedStyle(el.querySelectorAll('.queue-item')[1]!, '::before');
          return { bottom: bottom.width, inner: inner.width, stroke: bottom.borderTopWidth };
        });
        expect(divider.stroke).toBe('1px');
        expect(divider.bottom).toBe(divider.inner);
        await expect(queue).toHaveCSS(
          'background-color',
          theme === 'dark' ? 'rgb(34, 34, 34)' : 'rgb(248, 251, 255)'
        );
        await expect(list.locator('.queue-item').nth(1)).toHaveCSS(
          'background-color',
          'rgba(0, 0, 0, 0)'
        );
        await page.evaluate(() => document.fonts.ready);
        await composer.scrollIntoViewIfNeeded();
        const before = (await goal.boundingBox())!;
        await list.evaluate((element) => (element.scrollTop = element.scrollHeight));
        await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        expect((await goal.boundingBox())!.y).toBeCloseTo(before.y, 2);
        expect((await goal.boundingBox())!.height).toBeCloseTo(before.height, 2);
        const boundaries = await composer.evaluate((element) =>
          ['.composer-queue', '.composer-attachments', '.composer-command-states', 'textarea'].map(
            (selector) => {
              const rect = element.querySelector(selector)!.getBoundingClientRect();
              return { top: rect.top, bottom: rect.bottom };
            }
          )
        );
        for (let index = 1; index < boundaries.length; index++)
          expect(boundaries[index]!.top).toBeGreaterThanOrEqual(
            boundaries[index - 1]!.bottom - 1 / 64
          );
        const input = composer.locator('textarea');
        await input.fill('Keep this draft');
        const goalBeforeAppend = (await goal.boundingBox())!;
        await page.evaluate(() => {
          const queue = (window as unknown as { utilityQueue: UtilityQueue }).utilityQueue;
          const items = queue.items();
          queue.replace([
            ...items,
            { ...items[0]!, queueItemId: 'latest-item', content: 'Latest queued message' }
          ]);
        });
        await expect(list.locator('.queue-item')).toHaveCount(9);
        await expect
          .poll(() =>
            list.evaluate(
              (element) => element.scrollHeight - element.clientHeight - element.scrollTop
            )
          )
          .toBeLessThanOrEqual(1);
        expect((await goal.boundingBox())!.y).toBeCloseTo(goalBeforeAppend.y, 2);
        await expect(input).toBeFocused();
        await page.locator('.composer').screenshot({
          path: testInfo.outputPath(`composer-work-layout-${theme}-${width}.png`)
        });
        await composer.locator('.composer-skill-state').click();
        await expect(composer.locator('.composer-skill-state')).toHaveCount(0);
        await expect(input).toHaveValue('Keep this draft');
        await expect(goal.locator('.goal-objective')).toHaveText('Review the pending goal');
        await expect(list.locator('.queue-item')).toHaveCount(9);
        await goal.getByRole('button', { name: 'Edit', exact: true }).click();
        await expect(goal.locator('textarea')).toBeVisible();
        await expect(goal.getByRole('button', { name: 'Update', exact: true })).toBeVisible();
        if (width < 768)
          await expect
            .poll(() =>
              page
                .locator('.composer-host')
                .evaluate((element) =>
                  Math.abs(
                    element.getBoundingClientRect().height -
                      element.querySelector('.composer')!.getBoundingClientRect().height
                  )
                )
            )
            .toBeLessThan(1);
        await expect(list.locator('.queue-item').last()).toBeInViewport();
        await goal.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(goal.locator('.goal-objective')).toBeVisible();
        await input.focus();
        const firstQueueItem = await page.evaluate(
          () => (window as unknown as { utilityQueue: UtilityQueue }).utilityQueue.items()[0]!
        );
        await page.evaluate(() => {
          const queue = (window as unknown as { utilityQueue: UtilityQueue }).utilityQueue;
          queue.replace([]);
        });
        await expect(list).toHaveCount(0);
        await expect(goal.locator('.goal-objective')).toBeVisible();
        await page.evaluate((item) => {
          const queue = (window as unknown as { utilityQueue: UtilityQueue }).utilityQueue;
          queue.replace([
            {
              ...item,
              queueItemId: 'first-queue-item',
              clientMessageId: 'first-client-message',
              content: 'First queued message'
            }
          ]);
        }, firstQueueItem);
        await expect(list.locator('.queue-item')).toHaveCount(1);
        await expect(input).toBeFocused();
        await expect(input).toHaveValue('Keep this draft');
      }
    } finally {
      await context.close();
    }
  });

  test(`Pending work stays compact and scrolls without shrinking rows at ${width}px`, async ({
    browser
  }, testInfo) => {
    const context = await browser.newContext({
      viewport: { width, height: 844 },
      isMobile: width < 768,
      hasTouch: width < 768
    });
    try {
      const page = await context.newPage();
      for (const theme of ['dark', 'daylight']) {
        for (const count of [3, 8]) {
          await page.goto(
            `${fixture.url}visual-alignment.html?utility-interaction&queue-count=${count}&theme=${theme}`
          );
          const queue = page.locator('.composer-queue');
          const rows = queue.locator('.queue-item');
          await expect(rows).toHaveCount(count);
          await page.evaluate(() => document.fonts.ready);
          const layout = await queue.evaluate((element) => {
            const body = element.querySelector('.work-item-content')!;
            const list = element.querySelector('.composer-work-list')!;
            return {
              height: element.getBoundingClientRect().height,
              maxHeight: Number.parseFloat(getComputedStyle(element).maxHeight),
              bodyFont: getComputedStyle(body).fontSize,
              minRowHeight: Number.parseFloat(
                getComputedStyle(element.querySelector('.queue-item')!).minHeight
              ),
              rowHeights: Array.from(
                element.querySelectorAll('.queue-item'),
                (row) => row.getBoundingClientRect().height
              ),
              scrolls: list.scrollHeight > list.clientHeight
            };
          });
          await expect(queue.locator('.composer-queue-heading')).toHaveCount(0);
          await expect(queue.locator('ol')).toHaveCSS('border-top-width', '0px');
          expect(layout.bodyFont).toBe(width < 768 ? '11px' : '12px');
          const maximumHeight = width < 768 ? 120 : 148;
          const precision = 1 / 64;
          expect(layout.minRowHeight).toBe(28);
          expect(layout.maxHeight).toBe(maximumHeight);
          expect(layout.rowHeights).toHaveLength(count);
          for (const rowHeight of layout.rowHeights)
            expect(Math.abs(rowHeight - 28)).toBeLessThanOrEqual(precision);
          const kindLines = await rows.locator('.work-item-kind').evaluateAll((elements) =>
            elements.map((element) => {
              const range = document.createRange();
              range.selectNodeContents(element);
              return [...range.getClientRects()].filter((rect) => rect.width > 0).length;
            })
          );
          expect(kindLines).toEqual(Array(count).fill(1));
          expect(Math.abs(layout.height - (count === 3 ? 89 : maximumHeight))).toBeLessThanOrEqual(
            precision
          );
          expect(layout.scrolls).toBe(count === 8);
          if (width >= 768 && count === 3) {
            const middle = rows.nth(1);
            await middle.hover();
            const highlight = await middle.evaluate((row) => {
              const fill = getComputedStyle(row, '::after');
              const divider = getComputedStyle(row, '::before');
              return {
                color: fill.backgroundColor,
                above: parseFloat(fill.top) - parseFloat(divider.borderTopWidth),
                below: parseFloat(fill.bottom)
              };
            });
            expect(highlight.color).not.toBe('rgba(0, 0, 0, 0)');
            expect(highlight.above).toBe(2);
            expect(highlight.below).toBe(2);
          }
          await queue.screenshot({
            path: testInfo.outputPath(`pending-work-${theme}-${width}-${count}.png`)
          });
          if (count === 8) {
            const list = queue.locator('.composer-work-list');
            await list.evaluate((element) => (element.scrollTop = element.scrollHeight));
            await expect
              .poll(() => list.evaluate((element) => element.scrollTop))
              .toBeGreaterThan(0);
            const last = rows.last();
            const rowHeightBeforeEdit = (await last.boundingBox())!.height;
            await last.getByRole('button', { name: 'Edit', exact: true }).click();
            await expect(last.locator('textarea')).toBeVisible();
            await last.locator('textarea').fill('Updated last queued message');
            await last.getByRole('button', { name: 'Save', exact: true }).click();
            await expect(last.locator('.work-item-content')).toHaveText(
              'Updated last queued message'
            );
            expect((await last.boundingBox())!.height).toBeCloseTo(rowHeightBeforeEdit, 2);
          }
        }
      }
    } finally {
      await context.close();
    }
  });

  test(`Queue text keeps glyphs clear of clipped edges without increasing row height at ${width}px`, async ({
    browser
  }, testInfo) => {
    const context = await browser.newContext({
      viewport: { width, height: 844 },
      isMobile: width < 768,
      hasTouch: width < 768
    });
    try {
      const page = await context.newPage();
      await page.goto(`${fixture.url}visual-alignment.html?utility-interaction`);
      await page.evaluate(() => document.fonts.ready);
      const row = page.locator('.queue-item');
      const originalHeight = (await row.boundingBox())!.height;
      const actions = row.locator('.queue-item-actions');
      await actions.getByRole('button', { name: 'Edit', exact: true }).click();
      const text = 'g j p q y · review fix loop again, 有问题额外review一轮 commit';
      await row.locator('textarea').fill(text);
      await actions.getByRole('button', { name: 'Save', exact: true }).click();
      const paragraph = row.locator('.queue-item-content > p');
      await expect(paragraph).toHaveText(text);
      const layout = await paragraph.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const text = range.getBoundingClientRect();
        const paragraph = element.getBoundingClientRect();
        const content = element.parentElement!.getBoundingClientRect();
        const style = getComputedStyle(element);
        return {
          top: text.top - Math.max(paragraph.top, content.top),
          bottom: Math.min(paragraph.bottom, content.bottom) - text.bottom,
          fontSize: Number.parseFloat(style.fontSize),
          lineHeight: Number.parseFloat(style.lineHeight)
        };
      });
      await testInfo.attach('queue-text-layout', {
        body: JSON.stringify(layout),
        contentType: 'application/json'
      });
      await page.mouse.move(0, 0);
      await row.screenshot({ path: testInfo.outputPath(`queue-descenders-${width}.png`) });
      // Range bounds are line boxes, not painted ink; allow only subpixel rounding at the clip edge.
      expect(layout.lineHeight).toBeCloseTo(layout.fontSize * 1.5, 2);
      expect(layout.top).toBeGreaterThanOrEqual(-0.5);
      expect(layout.bottom).toBeGreaterThanOrEqual(-0.5);
      expect((await row.boundingBox())!.height).toBeCloseTo(originalHeight, 1);
      await expect(paragraph).toHaveCSS('white-space', 'nowrap');
      await expect(paragraph).toHaveCSS('text-overflow', 'ellipsis');
      expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
    } finally {
      await context.close();
    }
  });

  test(`Queue drag label stays compact without crowding content at ${width}px`, async ({
    browser
  }) => {
    const page = await browser.newPage({
      viewport: { width, height: 844 },
      isMobile: width < 768,
      hasTouch: width < 768
    });
    try {
      await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&queue-count=3`);
      const row = page.locator('.queue-item').first();
      await expect(row).toBeVisible();
      const drag = row.locator('.queue-drag');
      await expect(drag).toBeVisible();
      const layout = await row.evaluate((element) => {
        const drag = element.querySelector('.queue-drag')!.getBoundingClientRect();
        const label = element.querySelector('.work-item-kind')!.getBoundingClientRect();
        const content = element.querySelector('.queue-item-content')!.getBoundingClientRect();
        const actions = element.querySelector('.queue-item-actions')!.getBoundingClientRect();
        return {
          dragWidth: drag.width,
          dragGap: label.left - drag.right,
          contentGap: content.left - label.right,
          actionGap: actions.left - content.right,
          right: element.getBoundingClientRect().right,
          actionsRight: actions.right
        };
      });
      expect(layout.dragWidth).toBe(24);
      expect(layout.dragGap).toBeCloseTo(4, 0);
      expect(layout.contentGap).toBeCloseTo(width < 768 ? 6 : 8, 0);
      expect(layout.actionGap).toBeCloseTo(width < 768 ? 6 : 8, 0);
      expect(layout.actionsRight).toBeLessThanOrEqual(layout.right);
    } finally {
      await page.close();
    }
  });

  test(`Queue and Goal editors cancel only their own draft with Escape at ${width}px`, async ({
    browser
  }) => {
    const context = await browser.newContext({
      viewport: { width, height: 844 },
      isMobile: width < 768,
      hasTouch: width < 768
    });
    try {
      const page = await context.newPage();
      await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&work-item-editing`);
      await page.evaluate(() => {
        document.body.dataset.outerEscape = '0';
        document.body.addEventListener('keydown', (event) => {
          if (event.key === 'Escape' && !event.isComposing)
            document.body.dataset.outerEscape = String(
              Number(document.body.dataset.outerEscape) + 1
            );
        });
      });
      const queue = page.locator('.composer-queue');
      const queueEdit = queue
        .locator('.queue-item-actions')
        .getByRole('button', { name: 'Edit', exact: true });
      const goalEdit = queue
        .locator('.goal-actions')
        .getByRole('button', { name: 'Edit', exact: true });
      const queueInput = queue.locator('.composer-queue-input textarea');
      const goalInput = queue.locator('.goal-objective-input textarea');
      await queueEdit.click();
      await goalEdit.click();
      if (width < 768) {
        for (const input of [queueInput, goalInput]) {
          await input.blur();
          await expect(input).toHaveCSS('font-size', input === queueInput ? '11px' : '14px');
          await input.tap();
          await expect(input).toBeFocused();
          await expect(input).toHaveCSS('font-size', input === queueInput ? '11px' : '14px');
          await expect(input).toBeInViewport();
        }
      }
      await queueInput.fill('Unsaved queue draft');
      await goalInput.fill('Unsaved goal draft');
      for (const input of [queueInput, goalInput]) {
        const prevented = await input.evaluate((element) => {
          const event = new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
            isComposing: true
          });
          element.dispatchEvent(event);
          return event.defaultPrevented;
        });
        expect(prevented).toBe(false);
        await expect(input).toBeVisible();
      }
      await queueInput.focus();
      await page.keyboard.press('Tab');
      await expect(
        queue.locator('.queue-item-actions').getByRole('button', { name: 'Save' })
      ).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(queueInput).toBeFocused();
      await queueInput.press('Escape');
      await expect(queueInput).toHaveCount(0);
      await expect(queueEdit).not.toBeFocused();
      await expect(queue.locator('.queue-item-content > p')).toHaveText(
        'Review the pending change'
      );
      await expect(goalInput).toHaveValue('Unsaved goal draft');
      await queueEdit.click();
      await expect(queueInput).toHaveValue('Review the pending change');
      await goalInput.focus();
      await page.keyboard.press('Tab');
      await expect(
        queue.locator('.goal-editor-actions').getByRole('button', { name: 'Cancel' })
      ).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(goalInput).toBeFocused();
      await goalInput.press('Escape');
      await expect(goalInput).toHaveCount(0);
      await expect(goalEdit).not.toBeFocused();
      await expect(queue.locator('.goal-objective')).toHaveText('Review the pending goal');
      await expect(queueInput).toBeVisible();
      await goalEdit.click();
      await expect(goalInput).toHaveValue('Review the pending goal');

      await page.getByTestId('disable').click();
      const events = page.getByTestId('events');
      const before = await events.innerText();
      await queueInput.press('Enter');
      await queueInput.press('Control+Enter');
      await expect(events).toHaveText(before);
      for (const input of [queueInput, goalInput]) {
        await expect(input).not.toBeEditable();
        await input.press('Escape');
        await expect(input).toBeFocused();
        await expect(input).toBeVisible();
      }
      await page.getByTestId('disable').click();
      await queue.locator('.goal-editor-actions').getByRole('button', { name: 'Cancel' }).focus();
      await page.keyboard.press('Escape');
      await expect(goalInput).toHaveCount(0);
      await expect(goalEdit).not.toBeFocused();
      await queue.locator('.queue-item-actions').getByRole('button', { name: 'Save' }).focus();
      await page.keyboard.press('Escape');
      await expect(queueInput).toHaveCount(0);
      await expect(queueEdit).not.toBeFocused();
      await expect(page.locator('body')).toHaveAttribute('data-outer-escape', '0');
      await queueEdit.click();
      await queueInput.fill('First line');
      const composing = await queueInput.evaluate((field) =>
        field.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
            cancelable: true,
            isComposing: true
          })
        )
      );
      expect(composing).toBe(true);
      await expect(queueInput).toHaveValue('First line');
      await queueInput.press('Enter');
      if (width < 768) {
        await expect(queueInput).toHaveValue('First line\n');
        await expect(queueInput).toBeFocused();
        await expect(queueInput).toHaveAttribute('enterkeyhint', 'enter');
        await queueInput.press('B');
        await queue.locator('.queue-item-actions').getByRole('button', { name: 'Save' }).click();
      }
      await expect(queueInput).toHaveCount(0);
      await expect(queue.locator('.queue-item-content > p')).toHaveText(
        width < 768 ? 'First line B' : 'First line'
      );
      await queueEdit.click();
      await expect(queueInput).toHaveValue(width < 768 ? 'First line\nB' : 'First line');
      await queueInput.fill('Execute this edit');
      await queueInput.press('Control+Enter');
      await expect(page.getByTestId('events')).toContainText('execute');
      await expect(queueInput).toHaveValue('Execute this edit');
    } finally {
      await context.close();
    }
  });
}

for (const theme of ['daylight', 'dark']) {
  test(`Queue retains display typography while Goal uses mobile input sizing in ${theme}`, async ({
    browser
  }, testInfo) => {
    for (const width of [1280, 390]) {
      const context = await browser.newContext({
        viewport: { width, height: 844 },
        isMobile: width < 768,
        hasTouch: width < 768
      });
      try {
        const page = await context.newPage();
        await page.goto(
          `${fixture.url}visual-alignment.html?utility-interaction&work-item-editing&theme=${theme}`
        );
        const queue = page.locator('.composer-queue');
        const kind = queue.locator('.goal-kind');
        for (const custom of [false, true]) {
          if (custom) {
            await queue.evaluate((element) => {
              (element as HTMLElement).style.setProperty('--mar-font-size-meta', '14px');
              (element as HTMLElement).style.setProperty('--mar-font-size-input', '18px');
            });
          }
          const colors = custom ? await customPalette(page) : await palette(page);
          await expect(kind).toHaveCSS('color', colors.secondary);
          await expect(kind).toHaveCSS('font-weight', '400');
          await expect(queue.locator('.queue-item-content > p')).toHaveCSS('color', colors.primary);
          if (!custom)
            await queue.screenshot({ path: testInfo.outputPath(`pending-work-${width}.png`) });
          for (const kind of ['queue', 'goal']) {
            const display = queue.locator(
              kind === 'queue' ? '.queue-item-content > p' : '.goal-objective'
            );
            await expect(display).toBeVisible();
            const typography = await display.evaluate((element) => {
              const style = getComputedStyle(element);
              return { size: style.fontSize, family: style.fontFamily, weight: style.fontWeight };
            });
            const edit = queue.locator(
              kind === 'queue'
                ? '.queue-item-actions > button:first-child'
                : '.goal-actions > button:nth-child(2)'
            );
            await edit.click();
            const input = queue.locator(
              kind === 'queue' ? '.composer-queue-input textarea' : '.goal-objective-input textarea'
            );
            await expect(input).toHaveCSS(
              'font-size',
              kind === 'goal' && width < 768 ? (custom ? '18px' : '14px') : typography.size
            );
            await expect(input).toHaveCSS('font-family', typography.family);
            await expect(input).toHaveCSS('font-weight', typography.weight);
            if (kind === 'queue') {
              const editor = queue.locator('.composer-queue-input');
              const row = queue.locator('.queue-item.editing');
              await expect(row).toHaveCSS('padding-block', '3px');
              await expect(editor).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
              await expect(input).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
              await page.mouse.move(0, 0);
              await input.blur();
              await expect(editor).toHaveCSS(
                'box-shadow',
                `${colors.inputBorder} 0px 0px 0px 1px inset`
              );
              if (width >= 768) {
                await input.hover();
                await expect(editor).toHaveCSS(
                  'box-shadow',
                  `${colors.inputBorderHover} 0px 0px 0px 1px inset`
                );
              }
              await input.focus();
              await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
              await expect(editor).toHaveCSS(
                'box-shadow',
                `${colors.inputBorderFocus} 0px 0px 0px 1px inset`
              );
              if (!custom && width === 1280)
                await editor.screenshot({ path: testInfo.outputPath('queue-editor-focused.png') });
            }
            if (kind === 'goal' && width < 768) {
              const label = (await queue.locator('.goal-kind').boundingBox())!;
              const editor = (await input.boundingBox())!;
              expect(editor.y - label.y - label.height).toBeGreaterThanOrEqual(4);
              await expect(queue.locator('.goal-editor-actions')).toBeInViewport({ ratio: 1 });
            }
            await input.fill(`Updated ${kind} content`);
            await queue
              .locator(
                kind === 'queue'
                  ? '.queue-item-actions > button:first-child'
                  : '.goal-editor-actions > button:last-child'
              )
              .click();
            await expect(input).toHaveCount(0);
            await expect(display).toHaveText(`Updated ${kind} content`);
            await expect(display).toHaveCSS('font-size', typography.size);
          }
        }
      } finally {
        await context.close();
      }
    }
  });

  test(`Aside toggle has no persistent highlight in ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&theme=${theme}`);
    const expand = page.getByRole('button', { name: 'Open auxiliary workspace', exact: true });
    const collapse = page.getByRole('button', {
      name: 'Collapse auxiliary workspace',
      exact: true
    });
    const aside = page.locator('#fixture-utility-aside');
    const menuTrigger = page.locator('.workspace-more-button');

    for (const custom of [false, true]) {
      const colors = custom ? await customPalette(page) : await palette(page);
      await expect(expand).toHaveAttribute('aria-expanded', 'false');
      await expect(expand.locator('svg')).toHaveAttribute('data-mar-icon', 'panel-right');
      await expect(expand.locator('svg path[fill="currentColor"]')).toHaveCount(0);
      const { width, height } = (await expand.boundingBox())!;
      await expand.click();
      await expect(aside).toBeVisible();
      await expect(collapse).toHaveAttribute('aria-expanded', 'true');
      await expect(collapse.locator('svg')).toHaveAttribute(
        'data-mar-icon',
        'panel-right-expanded'
      );
      await expect(collapse.locator('svg path[fill="currentColor"]')).toHaveCount(1);
      expect(await collapse.boundingBox()).toMatchObject({ width, height });
      await page.mouse.move(0, 0);
      await page.getByTestId('disable').focus();
      await expect(collapse).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(collapse).toHaveCSS('color', colors.secondary);
      await checkUtility(page, collapse, colors);
      await collapse.press('Enter');
      await expect(aside).toBeHidden();
      await expect(expand).toBeFocused();
      await expect(expand.locator('svg')).toHaveAttribute('data-mar-icon', 'panel-right');

      await menuTrigger.click();
      await expect(menuTrigger).toHaveAttribute('aria-expanded', 'true');
      await page.mouse.move(0, 0);
      expect(await menuTrigger.evaluate((el) => el.matches(':hover, :focus-visible'))).toBe(false);
      await expect(menuTrigger).toHaveCSS('background-color', colors.actionHover);
      await menuTrigger.click();
      await expect(menuTrigger).toHaveAttribute('aria-expanded', 'false');
    }
  });

  for (const width of [1280, 390]) {
    test(`actual utility controls use neutral feedback in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&theme=${theme}`);
      await expect(page.locator('.queue-item-actions').getByRole('button')).toHaveCount(3);
      const header = page.locator('.conversation-header');
      await expect(header.locator('.mar-session-activity')).toHaveCount(0);
      await expect(header).not.toHaveAttribute('activity');
      await expect(header).not.toHaveAttribute('activity-label');
      const performanceInfo = page.getByTestId('performance-icon');
      await expect(performanceInfo).toHaveCSS('width', '20px');
      await expect(performanceInfo).toHaveCSS('height', '20px');
      const controls: [Locator, boolean, string?, ('secondary' | 'muted')?][] = [
        [page.getByTestId('native'), false],
        [page.getByTestId('mar-text-action'), true],
        [page.getByTestId('mar-icon-action'), false],
        [performanceInfo, true],
        [page.locator('.session-search-button'), true, '8px', 'muted'],
        [page.locator('.workspace-more-button'), false, '8px'],
        ...(await page.locator('.queue-item-actions').getByRole('button').all()).map(
          (control): [Locator, boolean] => [control, true]
        )
      ];
      if (width < 768)
        controls.push(
          ...(await header.locator('.conversation-header-tools').getByRole('button').all()).map(
            (control): [Locator, boolean] => [control, false]
          )
        );
      for (const custom of [false, true]) {
        const colors = custom ? await customPalette(page) : await palette(page);
        for (const [control, inline, radius, tone = 'secondary'] of controls) {
          await page.mouse.move(0, 0);
          await page.getByTestId('disable').focus();
          await expect(control).toHaveCSS('color', colors[tone]);
          await checkUtility(page, control, colors, inline, radius);
        }
        if (!custom) {
          await page.getByTestId('disable').scrollIntoViewIfNeeded();
          await page.screenshot({ path: testInfo.outputPath(`utility-${theme}-${width}.png`) });
        }
      }
      await page.getByTestId('disable').focus();
      await page.keyboard.press('Tab');
      await expect(page.getByTestId('native')).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('events')).toHaveText('native');
      await page
        .locator('.queue-item-actions')
        .getByRole('button', { name: 'Edit', exact: true })
        .press('Enter');
      await expect(page.getByTestId('events')).toHaveText('native|edit');
      if (width < 768) {
        await header.getByRole('button', { name: 'Open session list' }).press('Enter');
        await expect(page.getByTestId('events')).toHaveText('native|edit|surface:sessions');
      }
      await page.getByTestId('disable').click();
      for (const control of [
        page.getByTestId('native'),
        page.getByTestId('mar-text-action'),
        page.getByTestId('mar-icon-action'),
        page.locator('.session-search-button'),
        page.locator('.workspace-more-button'),
        page.locator('.queue-item-actions .work-item-primary-action')
      ]) {
        await expect(control).toBeDisabled();
        await control.evaluate((el) =>
          Promise.all(el.getAnimations().map((animation) => animation.finished))
        );
        const normal = await control.evaluate((el) => getComputedStyle(el).color);
        await control.hover({ force: true });
        await expect(control).toHaveCSS('color', normal);
        await expect(control).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      }
      const unavailable = page.getByTestId('aria-disabled-icon');
      const normal = await unavailable.evaluate((element) => getComputedStyle(element).color);
      await unavailable.hover();
      await expect(unavailable).toHaveCSS('color', normal);
      await expect(unavailable).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    });
  }

  test(`Attachment removal preserves danger feedback across stylesheet ordering in ${theme}`, async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}icon-system.html?attachment-icons=1&theme=${theme === 'daylight' ? 'light' : 'dark'}`
    );
    const control = page.locator('.composer-attachment-remove');
    const colors = await control.evaluate((element) => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--mar-action-hover-overlay)';
      probe.style.color = 'var(--mar-color-danger-text)';
      element.append(probe);
      const style = getComputedStyle(probe);
      const colors = { background: style.backgroundColor, danger: style.color };
      probe.remove();
      return colors;
    });
    // Public styles can load after lazy component styles in the application.
    await page.evaluate(() => {
      const style = document.querySelector('style[data-vite-dev-id$="/src/styles.css"]');
      if (!style) throw new Error('Shared action stylesheet is unavailable');
      document.head.append(style);
    });
    await control.hover();
    await expect(control).toHaveCSS('color', colors.danger);
    await expect(control).toHaveCSS('background-color', colors.background);
    await control.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(control).toBeFocused();
    await page.mouse.move(1, 1);
    await expect(control).toHaveCSS('color', colors.danger);
    await expect(control).toHaveCSS('outline-width', '2px');
    await page.keyboard.down('Space');
    await expect(control).toHaveCSS('color', colors.danger);
    await expect(control).toHaveCSS('background-color', colors.background);
    await page.keyboard.up('Space');
    await expect(page.locator('.composer-attachments li')).toHaveCount(0);
  });

  test(`Composer context percentage keeps transparent feedback in ${theme}`, async ({ page }) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        `${fixture.url}visual-alignment.html?theme=${theme}${width < 768 ? '&mobile=1' : ''}`
      );
      const control = page.locator('.composer-context-button');
      await expect(control).toHaveText('42%');
      await checkUtility(page, control, await palette(page), true);
      await control.press('Enter');
      await expect(page.getByTestId('compact-count')).toHaveText('1');
      await page.getByRole('button', { name: 'Toggle availability', exact: true }).click();
      await expect(control).toHaveAttribute('aria-disabled', 'true');
      await control.hover();
      await expect(control).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await control.press('Enter');
      await expect(page.getByTestId('compact-count')).toHaveText('1');
    }
  });

  test(`Native and hosted Composer attachment controls share neutral feedback in ${theme}`, async ({
    page
  }) => {
    for (const [query, selector, width] of [
      ['send-gesture', '.composer-attachment-button', 1280],
      ['hosted-gesture', '.conversation-icon-button', 390]
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture.url}workbench-style.html?${query}&theme=${theme}`);
      const control = page.locator(selector);
      await expect(control).toBeEnabled();
      const colors = await palette(page);
      await control.hover();
      await expect(control).toHaveCSS('background-color', colors.actionHover);
      await expect(control).toHaveCSS('border-radius', '50%');
      await expect(control).toHaveCSS('color', colors.primary);
      await page.mouse.move(0, 0);
      await page.keyboard.press('Tab');
      await control.focus();
      await expect(control).toHaveCSS('outline-color', colors.focus);
      await expect(control).toHaveCSS('outline-style', 'solid');
      await expect(control).toHaveCSS('background-color', colors.actionHover);
    }
  });

  test(`candidate hover preserves selection and text hierarchy in ${theme}`, async ({ page }) => {
    await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&theme=${theme}`);
    for (const custom of [false, true]) {
      const colors = custom ? await customPalette(page) : await palette(page);
      for (const kind of ['commands', 'files']) {
        const options = page.getByTestId(kind).getByRole('option');
        await page.mouse.move(0, 0);
        await expect(options.first()).toHaveCSS('background-color', colors.selected);
        await options.nth(1).hover();
        await expect(options.nth(1)).toHaveCSS('background-color', colors.overlayHover);
        await expect(options.first()).toHaveCSS('background-color', colors.selected);
        await options.first().hover();
        await expect(options.first()).toHaveCSS('background-color', colors.selected);
        await expect(options.first().locator('.candidate-name')).toHaveCSS('color', colors.primary);
        await expect(
          options.first().locator(kind === 'commands' ? '.candidate-description' : 'code')
        ).toHaveCSS('color', colors.secondary);
        if (kind === 'files')
          await expect(options.first().locator('.entry-kind')).toHaveCSS('color', colors.secondary);
      }
    }
    const commands = page.getByTestId('commands').getByRole('option');
    await commands.nth(1).press('Enter');
    await expect(page.getByTestId('events')).toContainText('command:second');
    await page.getByTestId('files').getByRole('option').nth(1).press('Enter');
    await expect(page.getByTestId('events')).toContainText('file:second.ts');
    await expect(page.getByTestId('events')).toContainText('command-active:1');
    await expect(page.getByTestId('events')).toContainText('file-active:1');
  });

  test(`completion rows stay compact and names stay regular in ${theme}`, async ({
    page
  }, info) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      for (const candidates of ['long-commands', 'skills', 'quick-prompts']) {
        await page.goto(
          `${fixture.url}visual-alignment.html?utility-interaction&theme=${theme}&candidates=${candidates}`
        );
        const colors = await palette(page);
        for (const kind of ['commands', 'files']) {
          const options = page.getByTestId(kind).getByRole('option');
          await expect(options).toHaveCount(2);
          const selectedName = options.first().locator('.candidate-name');
          const inactiveName = options.nth(1).locator('.candidate-name');
          await expect(selectedName).toHaveCSS('font-weight', '400');
          await expect(inactiveName).toHaveCSS('font-weight', '400');
          await expect(selectedName).toHaveCSS('color', colors.primary);
          await expect(inactiveName).toHaveCSS('color', colors.primary);
          await expect(
            options.nth(1).locator(kind === 'commands' ? '.candidate-description' : 'code')
          ).toHaveCSS('color', colors.secondary);
          const layout = await options.first().evaluate((option) => {
            const name = option.querySelector('.candidate-name')!.getBoundingClientRect();
            const row = option.getBoundingClientRect();
            const parts = [...option.children].map((part) => {
              const rect = part.getBoundingClientRect();
              return rect.top + rect.height / 2;
            });
            return {
              height: row.height,
              divider: getComputedStyle(option).borderBottomWidth,
              nameFits: name.right <= row.right,
              centerSpread: Math.max(...parts) - Math.min(...parts)
            };
          });
          expect(layout.height).toBeGreaterThanOrEqual(26);
          expect(layout.height).toBeLessThanOrEqual(width < 768 ? 32 : 30);
          expect(layout.divider).toBe('0px');
          expect(layout.nameFits).toBe(true);
          expect(layout.centerSpread).toBeLessThanOrEqual(1);
          if (kind === 'commands' && candidates === 'long-commands') {
            await expect(inactiveName).toHaveText(`/${'long-command-'.repeat(8)}`);
            expect(await inactiveName.evaluate((name) => name.scrollWidth > name.clientWidth)).toBe(
              true
            );
            const descriptions = options.locator('.candidate-description');
            const first = (await descriptions.first().boundingBox())!;
            const second = (await descriptions.nth(1).boundingBox())!;
            expect(Math.abs(first.x - second.x)).toBeLessThanOrEqual(1);
            expect(second.width).toBeGreaterThan(width < 500 ? 140 : 300);
          }
          await options.nth(1).hover();
          await expect(inactiveName).toHaveCSS('color', colors.primary);
          await expect(options.first()).toHaveAttribute('aria-selected', 'true');
          await expect(options.nth(1)).toHaveCSS('background-color', colors.overlayHover);
          if (kind === 'commands' && candidates === 'long-commands' && width === 1280) {
            await expect(page.getByRole('tooltip')).toContainText(`/${'long-command-'.repeat(8)}`);
          }
        }
        if (width === 1280 && candidates === 'quick-prompts') {
          await page.mouse.move(0, 0);
          await page
            .getByTestId('commands')
            .screenshot({ path: info.outputPath('quick-prompts.png') });
        }
      }
    }
  });
}

test('native utility keeps neutral pressed feedback outside hover', async ({ page }) => {
  await page.goto(`${fixture.url}visual-alignment.html?utility-interaction`);
  const colors = await customPalette(page);
  const control = page.getByTestId('native');
  await control.hover();
  await page.mouse.down();
  try {
    await page.mouse.move(0, 0);
    await expect(control).toHaveJSProperty('disabled', false);
    expect(await control.evaluate((el) => el.matches(':active') && !el.matches(':hover'))).toBe(
      true
    );
    await expect(control).toHaveCSS('color', colors.primary);
    await expect(control).toHaveCSS('background-color', colors.actionHover);
  } finally {
    await page.mouse.up();
  }
  await expect(control).toHaveCSS('color', colors.secondary);
});

test.describe('touch utility feedback', () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
  test('touch tap keeps a single original action and clears feedback after leaving', async ({
    page
  }) => {
    await page.goto(`${fixture.url}visual-alignment.html?utility-interaction`);
    const colors = await customPalette(page);
    const control = page.getByTestId('native');
    const supportsTapHighlight = await page.evaluate(() =>
      CSS.supports('-webkit-tap-highlight-color', 'transparent')
    );
    if (supportsTapHighlight)
      await expect(control).toHaveCSS('-webkit-tap-highlight-color', 'rgba(0, 0, 0, 0)');
    // Touch pseudo-class timing belongs to the browser; held :active is covered above.
    await control.tap();
    await expect(page.getByTestId('events')).toHaveText('native');
    await expect(control).toHaveCSS('transform', 'none');
    await page.touchscreen.tap(1, 1);
    await expect(control).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(control).toHaveCSS('color', colors.secondary);
  });
});

for (const width of [390, 1280])
  test(`Queue previews resources without a body and preserves them while editing at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&queue-count=3`);
    const rows = page.locator('.queue-item');
    await expect(rows).toHaveCount(3);
    const resource = (name: string, mime: string) => ({
      name,
      mime,
      path: `mar-attachment://11ab11ab-1234-4321-8901-123412341234/${name}`
    });
    const image = serializeComposerTag('mar_attachments', {
      files: [resource('screen.png', 'image/png')]
    });
    const files = serializeComposerTag('mar_attachments', {
      files: [resource('design.pdf', 'application/pdf'), resource('notes.txt', 'text/plain')]
    });
    const quote = serializeComposerTag('mar_references', {
      references: [
        {
          type: 'quote',
          id: 'excerpt',
          label: 'Reply',
          messageId: 'reply',
          source: 'assistant',
          text: 'Existing behavior',
          note: 'Change the timeout'
        }
      ]
    });
    await page.evaluate(
      (contents) => {
        const queue = (window as unknown as { utilityQueue: UtilityQueue }).utilityQueue;
        queue.replace(queue.items().map((item, i) => ({ ...item, content: contents[i]! })));
      },
      [image, quote, files]
    );
    const buttons = rows.locator('.queue-summary');
    await expect(buttons).toHaveCount(3);
    await expect(buttons).toHaveText(['1', '1', '2']);
    await expect(buttons.last().locator('svg')).toHaveCSS('width', '12px');
    await buttons.first().focus();
    await expect(buttons.first()).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('.queue-preview:visible')).toContainText('screen.png');
    await buttons.nth(1).hover();
    await expect(buttons.nth(1)).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('.queue-preview:visible')).toHaveCount(1);
    await buttons.nth(1).click();
    await expect(page.locator('.queue-preview .quote-excerpt')).toContainText('Existing behavior');
    await expect(page.locator('.queue-preview .quote-excerpt')).toContainText('Change the timeout');
    await page.keyboard.press('Escape');
    await buttons.nth(2).click();
    await expect(page.locator('.queue-preview:visible')).toContainText('design.pdf');
    await expect(page.locator('.queue-preview:visible')).toContainText('notes.txt');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('events')).toHaveText('');
    const row = rows.nth(1);
    await row.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect(row.locator('.queue-summary')).toHaveText('1');
    await row.locator('.queue-summary').click();
    await expect(page.locator('.queue-preview:visible')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.queue-preview:visible')).toHaveCount(0);
    await expect(row.getByRole('textbox')).toBeVisible();
    await row.getByRole('textbox').fill('Review');
    await buttons.nth(2).hover();
    await expect(buttons.nth(2)).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(page.locator('.queue-preview:visible')).toHaveCount(0);
    await expect(row.getByRole('textbox')).toHaveValue('Review');
    await row.getByRole('button', { name: 'Save', exact: true }).click();
    expect(
      await page.evaluate(
        () => (window as unknown as { utilityQueue: UtilityQueue }).utilityQueue.items()[1]!.content
      )
    ).toBe(`Review\n${quote}`);
    await expect(row.locator('.work-item-content')).toHaveText('Review');
    await expect(row.locator('.queue-summary')).toContainText('1');
    await page.setViewportSize({ width: 320, height: 844 });
    await page.evaluate((content) => {
      const q = (window as unknown as { utilityQueue: UtilityQueue }).utilityQueue;
      q.replace(q.items().map((item, i) => (i === 0 ? { ...item, content } : item)));
    }, `Review\n${image}\n${files}\n${quote}`);
    await expect(buttons.first()).toHaveAccessibleName(/Images 1.*Attachments 2.*References 1/);
    await expect(buttons.first().locator('.queue-total')).toHaveText('4');
    await expect(buttons.first().locator('.queue-total')).toBeVisible();
    expect(
      await buttons.first().evaluate((button) => button.scrollWidth <= button.clientWidth)
    ).toBe(true);
    await page.setViewportSize({ width: 420, height: 844 });
    await expect(buttons.first().locator('.queue-total')).toBeHidden();
    await page.evaluate(() => {
      const q = (window as unknown as { utilityQueue: UtilityQueue }).utilityQueue;
      q.replace(q.items().map((item, i) => (i === 0 ? { ...item, failed: true } : item)));
    });
    await expect(rows.first().getByRole('status')).toBeVisible();
    await expect(buttons.first().locator('.queue-total')).toBeVisible();
    expect(
      await rows
        .first()
        .locator('.work-item-content')
        .evaluate((p) => p.clientWidth >= 2 * parseFloat(getComputedStyle(p).fontSize))
    ).toBe(true);
  });

test('Queue shows image counts and filenames without loading previews', async ({ page }) => {
  await page.goto(`${fixture.url}visual-alignment.html?utility-interaction&queue-count=2`);
  await expect(page.locator('.queue-item')).toHaveCount(2);
  const requests: string[] = [];
  page.on('request', (request) => {
    if (request.resourceType() === 'image') requests.push(request.url());
  });
  const messages = [['first.png'], ['missing.png', 'second.png']].map((names) =>
    serializeComposerTag('mar_attachments', {
      files: names.map((name) => ({
        name,
        mime: 'image/png',
        path: `mar-attachment://11ab11ab-1234-4321-8901-123412341234/${name}`
      }))
    })
  );
  await page.evaluate((contents) => {
    const q = (window as unknown as { utilityQueue: UtilityQueue }).utilityQueue;
    q.replace(q.items().map((item, i) => ({ ...item, content: contents[i]! })));
  }, messages);
  const summaries = page.locator('.queue-summary');
  await expect(summaries).toHaveCount(2);
  await expect(summaries).toHaveText(['1', '2']);
  const details = page.locator('.queue-preview:visible');
  for (const [i, names] of [['first.png'], ['missing.png', 'second.png']].entries()) {
    await summaries.nth(i).click();
    await expect(details.locator('.queue-file')).toHaveText(names);
    await expect(details.locator('img,canvas,button')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(details).toHaveCount(0);
  }
  await expect(summaries.locator('img,canvas')).toHaveCount(0);
  await expect(page.getByTestId('events')).toHaveText('');
  expect(requests).toEqual([]);
});
