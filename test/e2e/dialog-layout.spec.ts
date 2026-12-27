import { expect, test, type Locator, type Page } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/web-core/src/styles.css
// @test-covers packages/mar-ui/components/dialog/MarDialog.vue
// @test-covers packages/mar-ui/components/table/MarTable.vue
// @test-covers packages/web-core/src/view/settings/ResourceManagementPanel.vue
// @test-covers packages/web-core/src/view/workspace/QuickOpenDialog.vue
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeEach(async ({ page }) => {
  await page.route('**/api/conversations?*', (route) =>
    route.fulfill({ json: { items: [], nextCursor: null } })
  );
});
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/dialog-layout.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

async function expectBounded(dialog: Locator): Promise<void> {
  await expect(dialog).toBeVisible();
  await dialog.evaluate(async (element) => {
    for (let current: Element | null = element; current; current = current.parentElement) {
      await Promise.allSettled(current.getAnimations().map((animation) => animation.finished));
    }
  });
  await expect
    .poll(() =>
      dialog.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const overlay = element.closest('.mar-ui-dialog-overlay[open]')!;
        const root = document.documentElement;
        const controls = element.querySelectorAll(
          ':scope > .mar-ui-dialog__header, :scope > .mar-ui-dialog__footer'
        );
        return {
          topInside: bounds.top >= -1,
          bottomInside: bounds.bottom <= window.innerHeight + 1,
          leftInside: bounds.left >= -1,
          rightInside: bounds.right <= window.innerWidth + 1,
          controlsInside: [...controls].every((control) => {
            const rect = control.getBoundingClientRect();
            return (
              rect.height === 0 || (rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1)
            );
          }),
          overlayScroll: overlay.scrollHeight - overlay.clientHeight,
          pageOverflow: root.scrollWidth - root.clientWidth
        };
      })
    )
    .toEqual({
      topInside: true,
      bottomInside: true,
      leftInside: true,
      rightInside: true,
      controlsInside: true,
      overlayScroll: 0,
      pageOverflow: 0
    });
}

async function expectScrollableBody(
  dialog: Locator,
  selector = '.mar-ui-dialog__body'
): Promise<void> {
  const body = dialog.locator(selector);
  await expect
    .poll(() => body.evaluate((element) => element.scrollHeight - element.clientHeight))
    .toBeGreaterThan(20);
  const header = dialog.locator('.mar-ui-dialog__header');
  const headerTop = (await header.boundingBox())!.y;
  await body.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect((await header.boundingBox())!.y).toBeCloseTo(headerTop, 0);
  await expectBounded(dialog);
}

async function expectSingleScrollRegion(dialog: Locator): Promise<void> {
  const count = await dialog
    .locator('.mar-ui-dialog__body')
    .evaluate(
      (body) =>
        [body, ...body.querySelectorAll('*')].filter(
          (element) =>
            /^(auto|scroll)$/.test(getComputedStyle(element).overflowY) &&
            element.scrollHeight > element.clientHeight + 1
        ).length
    );
  expect(count).toBe(1);
}

const viewports = [
  { width: 1280, height: 800 },
  { width: 390, height: 600 },
  { width: 844, height: 320 }
];

async function visit(page: Page, kind: string, theme = 'daylight'): Promise<void> {
  await page.goto(`${fixture.url}dialog-layout.html?kind=${kind}&theme=${theme}`);
}

test('Node management aligns filter typography and keeps rows compact without shrinking actions', async ({
  page
}, testInfo) => {
  for (const [width, theme] of [
    [1720, 'dark'],
    [1280, 'daylight'],
    [390, 'dark']
  ] as const) {
    await page.setViewportSize({ width, height: 720 });
    await visit(page, 'node-registration', theme);
    const keyword = page.getByPlaceholder('Name or ID');
    const status = page.getByRole('combobox', { name: 'Status:', exact: true });
    await expect(keyword).toBeVisible();
    const selectSize = await status.evaluate((control) => getComputedStyle(control).fontSize);
    expect(selectSize).toBe('13px');

    const typography = await keyword.evaluate((input) => {
      const text = getComputedStyle(input);
      const placeholder = getComputedStyle(input, '::placeholder');
      return {
        textSize: text.fontSize,
        placeholderSize: placeholder.fontSize,
        textWeight: text.fontWeight,
        placeholderWeight: placeholder.fontWeight,
        differentColors: placeholder.color !== text.color
      };
    });
    expect.soft(typography).toEqual({
      textSize: selectSize,
      placeholderSize: selectSize,
      textWeight: '400',
      placeholderWeight: '400',
      differentColors: true
    });

    const table = page.getByRole('table');
    const name = page.getByRole('cell', { name: 'Node', exact: true });
    const row = table.getByRole('row').filter({ has: name });
    const nameHeader = table.getByRole('columnheader', { name: 'Node Name' });
    const sort = nameHeader.getByRole('button');
    const edit = row.getByRole('button', { name: 'Edit', exact: true });
    await expect(row).toBeVisible();
    await expect(status).toHaveCSS('height', width < 768 ? '32px' : '30px');
    // Toolbar filters use the navigation scale; row actions and dialog fields use compact controls.
    const compact = await row.evaluate((el) =>
      parseFloat(getComputedStyle(el).getPropertyValue('--mar-compact-control-size'))
    );
    // The ownership heading can wrap to two lines at both widths.
    expect.soft((await nameHeader.boundingBox())!.height).toBeLessThanOrEqual(compact + 25);
    expect.soft((await row.boundingBox())!.height).toBeLessThanOrEqual(compact + 14);
    expect((await sort.boundingBox())!.height).toBeGreaterThanOrEqual(24);
    expect((await edit.boundingBox())!.height).toBeGreaterThanOrEqual(compact);
    const bodySize = '13px';
    const failed = table.getByRole('cell', { name: 'Upgrade Failed: NODE_UPGRADE_INSTALL_FAILED' });
    for (const cell of [name, row.getByRole('cell', { name: 'Up to Date' }), failed]) {
      await expect(cell).toHaveCSS('font-size', bodySize);
    }
    expect(await failed.evaluate((cell) => cell.scrollWidth <= cell.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`node-management-density-${width}.png`) });

    await edit.click();
    if (width === 390) {
      // Clicking the action column scrolls the table viewport, not the whole page.
      const { tableOffset, pageOffset } = await table.evaluate((element) => ({
        tableOffset: element.parentElement!.scrollLeft,
        pageOffset: window.scrollX
      }));
      expect(tableOffset).toBeGreaterThan(0);
      expect(pageOffset).toBe(0);
    }
    const editor = page
      .getByRole('dialog', { name: 'Edit Node' })
      .getByRole('textbox', { name: 'Node Name', exact: true });
    await expect(editor).toHaveValue('Node');
    const editorSize =
      width < 768
        ? '13px'
        : await editor.evaluate((el) =>
            getComputedStyle(el).getPropertyValue('--mar-ui-font-size-control').trim()
          );
    await expect(editor).toHaveCSS('font-size', editorSize);
    expect(
      await editor.evaluate((input) => getComputedStyle(input, '::placeholder').fontSize)
    ).toBe(editorSize);
  }
});

test('Node registration uses text-only footer actions and wraps them without overflow', async ({
  page
}, testInfo) => {
  for (const [width, theme] of [
    [1280, 'daylight'],
    [390, 'dark'],
    [320, 'dark']
  ] as const) {
    await page.setViewportSize({ width, height: 720 });
    await visit(page, 'node-registration', theme);
    const register = page.getByRole('button', { name: 'Register Node', exact: true });
    const toolbar = page.locator('.mar-table-actions').filter({ has: register });
    await expect(register).toBeVisible();
    const registerBox = (await register.boundingBox())!;
    for (const name of ['Refresh', 'Register Node', 'Push all']) {
      const action = toolbar.getByRole('button', { name, exact: true });
      const fontSize = await action.evaluate((button) => getComputedStyle(button).fontSize);
      await expect(action.locator('[data-mar-icon]')).toHaveCSS('height', fontSize);
      const box = (await action.boundingBox())!;
      expect(box.height).toBeCloseTo(registerBox.height, 0);
      if (width !== 320) expect(box.y).toBeCloseTo(registerBox.y, 0);
    }
    await toolbar.screenshot({ path: testInfo.outputPath(`node-actions-${width}.png`) });
    if (width === 320) {
      await page.addStyleTag({
        content: '.mar-ui-dialog__footer { --mar-ui-font-size-control: 18px; }'
      });
    }
    await register.click();
    const dialog = page.getByRole('dialog', { name: 'Register Node' });
    await expectBounded(dialog);
    const footer = dialog.locator('.mar-ui-dialog__footer');
    const close = footer.getByRole('button', { name: 'Close', exact: true });
    const create = footer.getByRole('button', { name: 'Create registration key' });
    await expect(close.locator('[data-mar-icon]')).toHaveCount(0);
    await expect(create.locator('[data-mar-icon]')).toHaveCount(0);
    const footerBox = (await footer.boundingBox())!;
    const closeBox = (await close.boundingBox())!;
    const createBox = (await create.boundingBox())!;
    expect(createBox.x + createBox.width).toBeCloseTo(footerBox.x + footerBox.width, 0);
    expect(createBox.x).toBeGreaterThanOrEqual(footerBox.x - 1);
    if (width === 320) {
      expect(closeBox.x + closeBox.width).toBeCloseTo(footerBox.x + footerBox.width, 0);
      expect(createBox.y - closeBox.y - closeBox.height).toBeCloseTo(8, 0);
    } else {
      expect(createBox.height).toBeCloseTo(closeBox.height, 0);
      expect(createBox.y).toBeCloseTo(closeBox.y, 0);
      expect(createBox.x - closeBox.x - closeBox.width).toBeCloseTo(8, 0);
    }
    await dialog.screenshot({ path: testInfo.outputPath(`node-registration-${width}.png`) });
    await close.click();
    await expect(dialog).toBeHidden();
  }
});

for (const [kind, title] of [
  ['short', 'Content dialog'],
  ['message', 'Long confirmation']
] as const) {
  test(`${kind} Escape restores focus without adding an outline to a pointer-opened trigger`, async ({
    page
  }) => {
    await visit(page, kind);
    const trigger = page.getByRole('button', { name: 'Open content' });
    const dialog = page.getByRole('dialog', { name: title });

    const initial = dialog.locator('[data-mar-dialog-panel]');
    await trigger.click();
    await expect(initial).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveCSS('outline-style', 'none');

    await trigger.click();
    await expect(initial).toBeFocused();
    await expect(initial).toHaveCSS('outline-style', 'none');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // Activation is not navigation. A key that does nothing must not light the trigger either.
    await page.keyboard.press('a');
    await expect(trigger).toHaveCSS('outline-style', 'none');
    await page.keyboard.press('Enter');
    await expect(initial).toBeFocused();
    await expect(initial).toHaveCSS('outline-style', 'none');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveCSS('outline-style', 'none');

    await trigger.click();
    await expect(initial).toBeFocused();
    await expect(initial).toHaveCSS('outline-style', 'none');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    await visit(page, kind);
    await page.keyboard.press('Tab');
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeVisible();
    await expect(initial).toBeFocused();
    await expect(initial).toHaveCSS('outline-style', 'none');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(trigger).not.toHaveCSS('outline-style', 'none');
  });
}

test('MessageBox accepts fresh Enter only on a normal panel and respects button navigation', async ({
  page
}) => {
  await visit(page, 'message');
  const trigger = page.getByRole('button', { name: 'Open content' });
  await trigger.focus();
  await page.keyboard.down('Enter');
  const panel = page.locator('.mar-message-box');
  await expect(panel).toBeFocused();
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await panel.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await page.keyboard.press('Shift+Enter');
  await expect(panel).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveTitle('confirmed');

  await trigger.click();
  await expect(panel).toBeFocused();
  const cancel = panel.getByRole('button', { name: 'Cancel' });
  // Scrollable content can be a native tab stop between Close and Cancel.
  for (let i = 0; i < 3 && !(await cancel.evaluate((button) => button.matches(':focus'))); i++)
    await page.keyboard.press('Tab');
  await expect(cancel).toBeFocused();
  await expect(cancel).not.toHaveCSS('outline-style', 'none');
  await page.keyboard.press('Enter');
  await expect(page).toHaveTitle('cancelled');

  await visit(page, 'danger');
  await trigger.click();
  await expect(cancel).toBeFocused();
  await expect(panel.locator('.mar-message-box__message [data-mar-icon]')).toHaveCount(0);
  const confirm = panel.getByRole('button', { name: 'Confirm' });
  await expect(confirm).toHaveClass(/mar-ui-button--danger/);
  await page.keyboard.press('Enter');
  await expect(page).toHaveTitle('cancelled');

  await trigger.click();
  await expect(cancel).toBeFocused();
  await panel.focus();
  await page.keyboard.press('Enter');
  await expect(panel).toBeFocused();
  await confirm.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveTitle('confirmed');
});

test('Reopening a detail dialog after Escape keeps the focus ring on keyboard controls only', async ({
  page
}) => {
  await visit(page, 'short', 'dark');
  const trigger = page.getByRole('button', { name: 'Open content' });
  const dialog = page.getByRole('dialog', { name: 'Content dialog' });
  await trigger.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await trigger.click();
  await expect(dialog.locator('[data-mar-dialog-panel]')).toHaveCSS('outline-style', 'none');
  await page.keyboard.press('Tab');
  const close = dialog.getByRole('button', { name: 'Close this dialog' });
  await expect(close).toBeFocused();
  await expect(close).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
});

test('Dialog focus return does not first refocus the opener when the dialog moves focus explicitly', async ({
  page
}) => {
  await visit(page, 'focus-return');
  const trigger = page.getByRole('button', { name: 'Open content' });
  const dialog = page.getByRole('dialog', { name: 'Content dialog' });
  await trigger.click();
  await expect(dialog.locator(':focus')).toHaveCount(1);
  await trigger.evaluate((button) =>
    button.addEventListener('focus', () => button.setAttribute('data-refocused', 'true'))
  );

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: 'Continue workflow' })).toBeFocused();
  await expect(trigger).not.toHaveAttribute('data-refocused', 'true');
});

test('Dialog and MessageBox titles use the panel title size', async ({ page }) => {
  for (const [viewport, theme] of [
    [viewports[0]!, 'daylight'],
    [viewports[1]!, 'dark']
  ] as const) {
    await page.setViewportSize(viewport);
    for (const kind of ['short', 'message']) {
      await visit(page, kind, theme);
      await page.getByRole('button', { name: 'Open content' }).click();
      const title = page.locator('.mar-ui-dialog__title:visible');
      await expect(title).toBeVisible();
      const sizes = await title.evaluate((element) => ({
        actual: getComputedStyle(element).fontSize,
        expected: getComputedStyle(document.documentElement)
          .getPropertyValue('--mar-font-size-title')
          .trim()
      }));
      expect(sizes.actual).toBe(viewport.width < 768 ? '14px' : sizes.expected);
      const actions = page.locator('.mar-ui-dialog:visible > .mar-ui-dialog__footer');
      await expect(actions).toHaveCSS('border-top-width', kind === 'message' ? '0px' : '1px');
      for (const action of await actions.getByRole('button').all()) {
        expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(30);
      }
    }
  }
});

for (const locale of ['en-US', 'zh-CN']) {
  for (const viewport of [viewports[0]!, viewports[1]!]) {
    test(`Workspace cleanup displays partial counts without a timeout error: ${locale} ${viewport.width}`, async ({
      page
    }) => {
      await page.setViewportSize(viewport);
      const theme = viewport.width < 768 ? 'dark' : 'daylight';
      await page.goto(
        `${fixture.url}dialog-layout.html?kind=cleanup&theme=${theme}&locale=${locale}`
      );
      await page.waitForLoadState('networkidle');
      await page.getByRole('button', { name: 'Open content' }).click();
      const dialog = page.getByRole('dialog');
      await expectBounded(dialog);
      const description = dialog.locator('.workspace-session-cleanup-description');
      await expect(description).toContainText(locale === 'en-US' ? 'cannot be undone' : '无法撤销');
      await expect(description).toContainText(
        locale === 'en-US' ? 'all of its child sessions' : '所有子会话'
      );
      await expect(description).not.toContainText(/native|原生/iu);
      await expect(dialog.locator('input')).toHaveValue('30');
      await dialog
        .getByRole('button', {
          name: locale === 'en-US' ? 'Clean up sessions' : '清理会话',
          exact: true
        })
        .click();
      await expect(
        dialog.getByRole('heading', {
          name: locale === 'en-US' ? 'Cleanup partially complete' : '已完成部分清理'
        })
      ).toBeVisible();
      await expect(
        dialog.getByText(locale === 'en-US' ? 'Not processed' : '待处理', { exact: true })
      ).toBeVisible();
      await expect(dialog.getByText('7', { exact: true })).toBeVisible();
      await expect(dialog.getByText('Codex 3', { exact: true })).toBeVisible();
      const statistics = dialog.locator('.workspace-session-cleanup-statistics');
      const cells = statistics.locator(':scope > div');
      await expect(cells).toHaveCount(4);
      const boxes = await cells.evaluateAll((elements) =>
        elements.map((element) => {
          const rect = element.getBoundingClientRect();
          return {
            top: rect.top,
            overflow: element.scrollWidth - element.clientWidth
          };
        })
      );
      expect(new Set(boxes.map((box) => box.top)).size).toBe(viewport.width < 768 ? 2 : 1);
      expect(boxes.every((box) => box.overflow <= 1)).toBe(true);
      await expect(page.locator('.mar-message--error')).toHaveCount(0);
      await expectBounded(dialog);
      await dialog
        .getByRole('button', { name: locale === 'en-US' ? 'Close' : '关闭', exact: true })
        .click();
      await expect(dialog).toHaveCount(0);
    });
  }
}

for (const theme of ['daylight', 'dark']) {
  for (const resource of ['Skills', 'MCP']) {
    test(`Loaded ${resource} scrolls inside its dialog without overlay scrolling: ${theme}`, async ({
      page
    }, testInfo) => {
      for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        await visit(page, 'workspace', theme);
        await page.getByRole('button', { name: 'More workspace actions' }).click();
        await page
          .getByRole('menuitem', {
            name: resource === 'Skills' ? 'Loaded skills' : 'Loaded MCP',
            exact: true
          })
          .click();
        const dialog = page.locator('.mar-ui-dialog:visible');
        const rows = dialog.locator('.effective-skill-row');
        await expect(rows).toHaveCount(60);
        await expect(rows.nth(3).locator('strong')).toHaveText(
          resource === 'Skills' ? 's'.repeat(64) : 'W'.repeat(128)
        );
        await expect
          .poll(() =>
            dialog
              .locator('.mar-ui-dialog__body')
              .evaluate((body) => body.scrollWidth - body.clientWidth)
          )
          .toBe(0);
        if (resource === 'Skills') {
          await expect(rows.nth(0).locator('.mar-ui-tag')).toHaveText(['Node HOME']);
          await expect(rows.nth(1).locator('.mar-ui-tag')).toHaveText(['Workspace']);
          await expect(rows.nth(2).locator('.mar-ui-tag')).toHaveText([
            'Incomplete installation',
            'Workspace'
          ]);
        }
        await expectBounded(dialog);
        await expectScrollableBody(dialog);
        await expectSingleScrollRegion(dialog);
        await expect(
          dialog.getByText(resource === 'Skills' ? 'Skill 60' : 'MCP 60', { exact: true })
        ).toBeInViewport();
        await page.screenshot({
          path: testInfo.outputPath(`${viewport.width}-${viewport.height}.png`)
        });
        await dialog.getByRole('button', { name: 'Close this dialog' }).click();
        await expect(dialog).toBeHidden();
      }
    });
  }

  for (const kind of ['details', 'table', 'form']) {
    test(`Long ${kind} keeps dialog controls visible while the body scrolls: ${theme}`, async ({
      page
    }) => {
      for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        await visit(page, kind, theme);
        await page.getByRole('button', { name: 'Open content' }).click();
        const dialog = page.locator('.mar-ui-dialog:visible');
        await expectBounded(dialog);
        if (kind === 'form') {
          await dialog.getByRole('combobox', { name: 'First field' }).focus();
          await page.keyboard.press('ArrowDown');
          await page.getByRole('option', { name: 'Selected option' }).click();
        }
        const footer = dialog.locator('.mar-ui-dialog__footer');
        const footerTop = (await footer.boundingBox())!.y;
        await expectScrollableBody(dialog);
        expect((await footer.boundingBox())!.y).toBeCloseTo(footerTop, 0);
        await expect(footer).toBeInViewport();
        await expectSingleScrollRegion(dialog);
        await footer.getByRole('button').click();
        await expect(dialog).toBeHidden();
      }
    });
  }
}

for (const kind of ['details', 'mcp-details']) {
  test(`A maximum-length ${kind} name cannot hide content or footer actions`, async ({ page }) => {
    for (const viewport of [
      { width: 390, height: 320 },
      { width: 844, height: 320 }
    ]) {
      await page.setViewportSize(viewport);
      await page.goto(`${fixture.url}dialog-layout.html?kind=${kind}&long-name=1`);
      await page.getByRole('button', { name: 'Open content' }).click();
      const dialog = page.locator('.mar-ui-dialog:visible');
      await expectBounded(dialog);
      const name = dialog
        .locator('.mar-ui-dialog__body')
        .getByText((kind === 'details' ? 'w' : 'W').repeat(128), { exact: true });
      await expect(name).toBeVisible();
      await expect
        .poll(() => dialog.locator('.mar-ui-dialog__body').evaluate((el) => el.clientHeight))
        .toBeGreaterThan(60);
      await expectScrollableBody(dialog);
      await dialog.locator('.mar-ui-dialog__footer').getByRole('button').click();
      await expect(dialog).toBeHidden();
    }
  });
}

test('Quick Open accepts typing during its enter animation without taking focus back later', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await visit(page, 'quick');
  await page.addStyleTag({
    content:
      '.mar-ui-dialog-overlay[open]:not([data-closing]) { animation-duration: 2s !important; }'
  });
  await page.getByRole('button', { name: 'Open content' }).click();
  const dialog = page.getByRole('dialog', { name: 'Quick Open' });
  const entering = page.locator('.mar-ui-dialog-overlay[open]:not([data-closing])');
  const enteringAnimation = () =>
    entering.evaluate((element) =>
      element.getAnimations().some((animation) => animation.playState === 'running')
    );
  const input = dialog.getByRole('textbox');
  const filter = dialog.getByRole('button', { name: 'Workspace', exact: true });
  await expect.poll(enteringAnimation).toBe(true);
  await expect(input).toBeFocused({ timeout: 1000 });
  await page.keyboard.type('readme');
  await expect(input).toHaveValue('readme');
  await expect.poll(enteringAnimation).toBe(true);
  await filter.focus();
  await expect(filter).toBeFocused();
  await expect.poll(enteringAnimation).toBe(false);
  await expect(filter).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: 'Open content' }).click();
  await expect(input).toBeFocused();
});

for (const { width, theme, locale, messages } of [
  {
    width: 1280,
    theme: 'dark',
    locale: 'zh-CN',
    messages: {
      title: '快速打开',
      conversation: '对话',
      all: '全部',
      searching: '对话: 正在查找…',
      empty: '未找到匹配结果',
      files: '文件: 正在查找…',
      incomplete: '结果不完整，请缩小查询范围。'
    }
  },
  {
    width: 390,
    theme: 'daylight',
    locale: 'en-US',
    messages: {
      title: 'Quick Open',
      conversation: 'Conversation',
      all: 'All',
      searching: 'Conversation: Searching…',
      empty: 'No matching results',
      files: 'File: Searching…',
      incomplete: 'Results are incomplete. Refine your query.'
    }
  }
]) {
  test(`Quick Open shows compact non-duplicate source feedback while indexing at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 720 });
    const readyQuery = Promise.withResolvers<void>();
    const allQuery = Promise.withResolvers<void>();
    await page.route('**/api/workspaces?*', (route) => route.fulfill({ json: { workspaces: [] } }));
    await page.route('**/files/search?*', (route) =>
      route.fulfill({ json: { files: { entries: [], indexState: 'BUILDING' } } })
    );
    await page.route('**/api/conversations?*', async (route) => {
      const q = new URL(route.request().url()).searchParams.get('query');
      if (q === 'foo') await readyQuery.promise;
      if (q === 'all') await allQuery.promise;
      await route.fulfill({
        json: {
          items:
            q === 'none'
              ? []
              : [
                  {
                    id: 'chat',
                    nodeId: 'host',
                    templateId: 'template',
                    templateName: 'Assistant',
                    title: q ? q + ' notes' : 'New conversation',
                    titleSource: q ? 'CUSTOM' : 'DEFAULT',
                    pinnedAt: null,
                    projectId: 'project',
                    directoryVersion: 1,
                    createdAt: 1,
                    lastActivityAt: 1,
                    updatedAt: 1
                  }
                ],
          projects: [{ id: 'project', name: 'Planning', pinnedAt: null, createdAt: 1 }],
          nextCursor: q === 'partial' ? 'next' : null
        }
      });
    });
    try {
      await page.goto(
        `${fixture.url}dialog-layout.html?kind=quick&quick-search&theme=${theme}&locale=${locale}`
      );
      await page.getByRole('button', { name: 'Open content' }).click();
      const dialog = page.getByRole('dialog', { name: messages.title });
      const panel = dialog.locator('.quick-open-dialog');
      const input = dialog.getByRole('textbox');
      const status = dialog.getByRole('status');
      const empty = dialog.getByText(messages.empty, { exact: true });
      await dialog.getByRole('button', { name: messages.conversation, exact: true }).click();
      await expect(empty).toHaveCount(0);
      await expect(dialog.getByRole('option')).toContainText(
        locale === 'zh-CN' ? '新建对话' : 'New conversation'
      );
      await input.fill('foo');
      await expect(status).toHaveCount(1);
      await expect(status).toHaveText(messages.searching);
      await panel.screenshot({ path: testInfo.outputPath('quick-open-searching.png') });

      readyQuery.resolve();
      const result = dialog.getByRole('option').filter({ hasText: 'Planning' });
      await expect(result.getByRole('button')).toBeEnabled();
      await expect(result.locator('[data-mar-icon="conversation"]')).toBeVisible();
      await expect(status).toBeEmpty();
      await expect(status.getByText(messages.incomplete, { exact: true })).toHaveCount(0);
      await expectBounded(dialog);
      const gap = async (before: Locator, after: Locator) => {
        const [first, second] = await Promise.all([before.boundingBox(), after.boundingBox()]);
        return second!.y - (first!.y + first!.height);
      };
      await panel.screenshot({ path: testInfo.outputPath('quick-open-available.png') });

      await input.fill('partial');
      const limit = status.getByText(messages.incomplete, { exact: false });
      await expect(limit).toBeVisible();
      await expect(status.getByText(messages.searching, { exact: true })).toHaveCount(0);
      await expect.poll(() => gap(dialog.getByRole('listbox'), status)).toBeGreaterThanOrEqual(6);

      await input.fill('none');
      await expect(empty).toBeVisible();
      await expect(status).toHaveText(messages.empty);
      await input.fill('all');
      await dialog.getByRole('button', { name: messages.all, exact: true }).click();
      const file = status.getByText(messages.files, { exact: true });
      const conversation = status.getByText(messages.searching, { exact: true });
      await expect(file).toBeVisible();
      await expect(conversation).toBeVisible();
      await expect.poll(() => gap(file, conversation)).toBeLessThanOrEqual(6);
      await panel.screenshot({ path: testInfo.outputPath('quick-open-all-sources.png') });

      allQuery.resolve();
      await expect(conversation).toHaveCount(0);
      await expect(file).toBeVisible();
      await expect(result).toBeVisible();
      await expect(result).toContainText('all notes');
      await expectBounded(dialog);
    } finally {
      readyQuery.resolve();
      allQuery.resolve();
    }
  });
}

test('Quick Open keeps file line syntax out of workspace name matching', async ({ page }) => {
  await page.route('**/api/workspaces?*', (route) =>
    route.fulfill({
      json: { workspaces: [{ id: 'same-name', displayName: 'foo.ts', path: '/work/same-name' }] }
    })
  );
  await page.route('**/files/search?*', (route) =>
    route.fulfill({
      json: {
        files: { entries: [{ path: 'src/foo.ts', name: 'foo.ts', kind: 'FILE', score: 999.99 }] }
      }
    })
  );
  await page.goto(`${fixture.url}dialog-layout.html?kind=quick&quick-search`);
  await page.getByRole('button', { name: 'Open content' }).click();
  const dialog = page.getByRole('dialog', { name: 'Quick Open' });
  const input = dialog.getByRole('textbox');
  const workspaces = dialog.getByRole('button', { name: 'Workspace', exact: true });
  await workspaces.click();
  await input.fill('foo.ts');
  await expect(dialog.getByRole('option')).toHaveText(/\/work\/same-name/);
  await expect(dialog.getByRole('option').locator('[data-mar-icon="workspace"]')).toBeVisible();

  await input.fill('foo.ts:12:3');
  await expect(dialog.getByRole('status')).toHaveText('No matching results');
  const fileRequest = page.waitForRequest((request) =>
    new URL(request.url()).pathname.endsWith('/files/search')
  );
  await dialog.getByRole('button', { name: 'All', exact: true }).click();
  expect(new URL((await fileRequest).url()).searchParams.get('q')).toBe('foo.ts');
  await expect(dialog.getByRole('option')).toHaveCount(1);
  await expect(dialog.getByRole('option')).toContainText('src/foo.ts');
  await expect(dialog.getByRole('option').locator('.file-type-icon')).toBeVisible();
  await expect(dialog.getByRole('option')).toHaveAttribute('aria-selected', 'true');
});

test('Quick Open All reports unavailable sources instead of a false empty result', async ({
  page
}) => {
  await page.route('**/api/workspaces?*', (route) => route.fulfill({ json: { workspaces: [] } }));
  await page.goto(`${fixture.url}dialog-layout.html?kind=quick&quick-search&quick-unavailable`);
  await page.getByRole('button', { name: 'Open content' }).click();
  const dialog = page.getByRole('dialog', { name: 'Quick Open' });
  const input = dialog.getByRole('textbox');
  const status = dialog.getByRole('status');

  await input.fill('missing');
  await expect(status.getByText('Unavailable for the current Workspace or Node.')).toHaveCount(1);
  await expect(status).not.toContainText('No matching results');

  await input.fill('src/missing.ts');
  await expect(status.getByText('Unavailable for the current Workspace or Node.')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Workspace', exact: true }).click();
  await expect(status).toContainText('No matching results');
});

test('Quick Open does not start a new query until the page is visible again', async ({ page }) => {
  await page.route('**/api/workspaces?*', (route) => route.fulfill({ json: { workspaces: [] } }));
  await page.route('**/files/search?*', (route) =>
    route.fulfill({ json: { files: { entries: [], nextCursor: null, truncated: false } } })
  );
  await page.goto(`${fixture.url}dialog-layout.html?kind=quick&quick-search`);
  await page.getByRole('button', { name: 'Open content' }).click();
  const dialog = page.getByRole('dialog', { name: 'Quick Open' });
  await dialog.getByRole('button', { name: 'File', exact: true }).click();
  const input = dialog.getByRole('textbox');
  const status = dialog.getByRole('status');
  await input.fill('before-hide.ts');
  await expect(status).toContainText('No matching results');

  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await input.fill('while-hidden.ts');
  await expect(status).toHaveText('');

  const resumed = page.waitForRequest(
    (request) => new URL(request.url()).searchParams.get('q') === 'while-hidden.ts'
  );
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await resumed;
  await expect(status).toContainText('No matching results');
});

test('Quick Open keeps source feedback visible until its exit animation completes', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.route('**/api/workspaces?*', (route) =>
    route.fulfill({
      status: 503,
      json: { error: 'WORKSPACE_QUERY_FAILED', message: 'Workspace query failed' }
    })
  );
  await visit(page, 'quick');
  const leaveStyle = await page.addStyleTag({
    content: '.mar-ui-dialog-overlay[data-closing] { animation-duration: 2s !important; }'
  });
  await page.getByRole('button', { name: 'Open content' }).click();
  const dialog = page.getByRole('dialog', { name: 'Quick Open' });
  const retry = dialog.getByRole('button', { name: 'Retry', exact: true });
  await expect(retry).toBeVisible();
  await dialog.evaluate((element) =>
    Promise.allSettled(element.getAnimations().map(({ finished }) => finished))
  );

  await page.keyboard.press('Escape');
  await expect(page.locator('.mar-ui-dialog-overlay[data-closing]')).toBeVisible();
  await expect(retry).toBeVisible();
  await leaveStyle.evaluate((style) => (style as HTMLStyleElement).remove());
  await expect(dialog).toHaveCount(0);
});

test('Quick Open keeps keyboard results visible when failed-source details expand', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 320 });
  let fail = true;
  await page.route('**/api/workspaces?*', async (route) => {
    await route.fulfill(
      fail
        ? {
            status: 503,
            json: { error: 'WORKSPACE_QUERY_FAILED', message: 'diagnostic '.repeat(120) }
          }
        : { json: { workspaces: [] } }
    );
  });
  await visit(page, 'quick');
  await page.getByRole('button', { name: 'Open content' }).click();
  const dialog = page.locator('.mar-ui-dialog:visible');
  const disclosure = dialog.locator('summary');
  const arrow = disclosure.locator('.mar-disclosure-icon');
  await expect(arrow).toBeVisible();
  await expect(arrow).toHaveCSS('transform', 'none');
  await disclosure.press('Enter');
  await expect(arrow).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)');
  await disclosure.click();
  await expect(arrow).toHaveCSS('transform', 'none');
  await disclosure.click();
  await expectBounded(dialog);
  const results = dialog.locator('.quick-open-results');
  await expect.poll(() => results.evaluate((el) => el.clientHeight)).toBeGreaterThanOrEqual(56);
  const notices = dialog.locator('.quick-open-statuses');
  await expect.poll(() => notices.evaluate((el) => el.clientHeight)).toBeGreaterThanOrEqual(32);
  const input = dialog.getByRole('textbox', { name: 'Quick Open', exact: true });
  for (let i = 0; i < 35; i++) await input.press('ArrowDown');
  await expect(dialog.locator('li[aria-selected="true"]')).toBeInViewport();
  await expect(input).toBeInViewport();
  await input.fill('Skill');
  await expect(dialog.locator('li[aria-selected="true"]')).toContainText('Skill 1');
  await expect(dialog.locator('li[aria-selected="true"]')).toBeInViewport();
  const retry = notices.getByRole('button', { name: 'Retry', exact: true });
  await retry.scrollIntoViewIfNeeded();
  await expect(retry).toHaveClass(/mar-ui-button--inline/);
  await expect(retry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await retry.hover();
  await expect(retry).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  fail = false;
  await retry.click();
  await expect(dialog.locator('details')).toHaveCount(0);
  await expectBounded(dialog);
  await expectSingleScrollRegion(dialog);
});

for (const { width, height } of [
  { width: 1280, height: 800 },
  { width: 390, height: 844 }
]) {
  test(`Quick Open keeps workspace name and Node on one row at ${width}px`, async ({
    page
  }, testInfo) => {
    const workspaces = [
      ['Release Check', '/work/projects/shared-console'],
      ['Workbench', '/work/projects/shared-console'],
      ['Personal', '/work/projects/personal'],
      ['Design System', '/work/projects/design-system/packages/components/storybook'],
      ['Documentation and Release Verification Workspace', '/work/projects/documentation'],
      ['API Console', '/work/projects/api-console'],
      ['Release Notes', '/work/projects/release-notes'],
      ['Sandbox', '/work/projects/sandbox']
    ].map(([displayName, path], index) => ({ id: `workspace-${index}`, displayName, path }));
    await page.setViewportSize({ width, height });
    await page.route('**/api/workspaces?*', (route) => {
      const nodeId = new URL(route.request().url()).searchParams.get('nodeId');
      return route.fulfill({
        json: { workspaces: nodeId === 'node' ? workspaces.slice(0, 1) : workspaces.slice(1) }
      });
    });
    await page.goto(`${fixture.url}dialog-layout.html?kind=quick&quick-compact&locale=zh-CN`);
    await page.getByRole('button', { name: 'Open content' }).click();
    const dialog = page.getByRole('dialog', { name: '快速打开' });
    const results = dialog.getByRole('listbox');
    const rows = results.getByRole('option');
    await expect(rows).toHaveCount(workspaces.length);
    const panel = dialog.locator('.mar-ui-dialog');
    await expectBounded(panel);
    await panel.screenshot({ path: testInfo.outputPath(`quick-open-${width}.png`) });

    for (const [index, row] of (await rows.all()).entries()) {
      const name = (await row.locator('.entry-name').boundingBox())!;
      const node = (await row
        .getByText(index === 0 ? 'build-linux' : 'dev-linux', { exact: true })
        .boundingBox())!;
      const path = (await row.locator('code').boundingBox())!;
      expect(node.x).toBeGreaterThanOrEqual(name.x + name.width);
      expect(node.y).toBeLessThan(name.y + name.height);
      // Firefox can round touching edges differently in separate bounding boxes.
      expect(Math.max(0, name.y + name.height - path.y)).toBeCloseTo(0, 3);
      expect(await row.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(48);
    }
    expect(await results.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(
      await results.evaluate((el) => el.clientWidth)
    );
    if (width === 390) {
      const name = 'Documentation and Release Verification Workspace';
      const row = rows.getByRole('button', { name: new RegExp(name, 'u') });
      const tooltip = page.getByRole('tooltip');
      await row.hover();
      await expect(tooltip).toHaveText(name);
      const input = dialog.getByRole('textbox', { name: '快速打开' });
      await input.press('Escape');
      await expect(tooltip).toHaveCount(0);
      await expect(input).toBeFocused();
      await page.mouse.move(0, 0);
      // Escape only dismisses the hover. Use real keyboard navigation to the clipped result.
      for (let i = 0; i <= workspaces.findIndex((entry) => entry.displayName === name); i++)
        await page.keyboard.press('Tab');
      await expect(row).toBeFocused();
      await expect(tooltip).toHaveText(name);
      await row.press('Escape');
      await expect(tooltip).toHaveCount(0);
      await expect(row).toBeFocused();
      await row.press('Escape');
      await expect(dialog).toHaveCount(0);
    }
  });
}

test('Forced colors keep the Quick Open filter visible while typing', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await page.route('**/api/workspaces?*', (route) => route.fulfill({ json: { workspaces: [] } }));
  await page.goto(`${fixture.url}dialog-layout.html?kind=quick&locale=en-US`);
  await page.getByRole('button', { name: 'Open content' }).click();
  const filters = page.getByRole('group', { name: 'Result types' });
  for (const name of ['Workspace', 'All']) {
    const current = filters.getByRole('button', { name, exact: true });
    await current.click();
    await page.getByRole('dialog').getByRole('textbox').first().focus();
    await page.mouse.move(0, 0);
    await expect(current).toHaveAttribute('aria-pressed', 'true');
    await expect(current).toHaveCSS('text-decoration-line', 'underline');
    await expect(
      filters.getByRole('button', { name: name === 'All' ? 'Workspace' : 'All', exact: true })
    ).toHaveCSS('text-decoration-line', 'none');
  }
});
test('Quick Open shows all five filters and the empty result on narrow phones', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.route('**/api/workspaces?*', (route) => route.fulfill({ json: { workspaces: [] } }));
  await page.goto(`${fixture.url}dialog-layout.html?kind=quick&quick-compact&locale=en-US`);
  await page.getByRole('button', { name: 'Open content' }).click();
  const filters = page.getByRole('group', { name: 'Result types' });
  await expect(filters.getByRole('button')).toHaveCount(5);
  await expect(filters).toHaveCSS('border-bottom-width', '1px');
  expect(await filters.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await filters.getByRole('button', { name: 'Workspace', exact: true }).click();
  const current = filters.getByRole('button', { name: 'Workspace', exact: true });
  await expect(current).toHaveAttribute('aria-pressed', 'true');
  await expect(current).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const empty = page.locator('.quick-open-statuses .mar-region-status');
  await expect(empty).toBeVisible();
  await expect(empty).toHaveCSS('padding-block-start', '8px');
});

test('Quick Open keeps a single candidate compact alongside source errors', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route('**/api/workspaces?*', async (route) => {
    await route.fulfill({
      status: 503,
      json: { error: 'WORKSPACE_QUERY_FAILED', message: 'Workspace query failed' }
    });
  });
  await visit(page, 'quick');
  const trigger = page.getByRole('button', { name: 'Open content' });
  await trigger.click();
  const dialog = page.locator('.mar-ui-dialog:visible');
  const input = dialog.getByRole('textbox', { name: 'Quick Open', exact: true });
  await expect(input).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
  await input.fill('Skill 60');
  const results = dialog.locator('.quick-open-results');
  await expect(results.getByRole('option')).toHaveCount(1);
  await expect
    .poll(() =>
      results.evaluate((list) =>
        Math.abs(list.clientHeight - list.firstElementChild!.getBoundingClientRect().height)
      )
    )
    .toBeLessThanOrEqual(1);
  await expectBounded(dialog);
  await expect(dialog.getByRole('button', { name: 'Retry', exact: true })).toBeInViewport();
  await input.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

for (const kind of ['node-removal', 'mail', 'registration', 'upload', 'quick']) {
  test(`${kind} remains bounded with a single body scroll region at low height`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 390, height: 320 });
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/conversations') return route.fallback();
      if (path.endsWith('/uploads/preflight')) {
        const { files } = route.request().postDataJSON() as { files: { name: string }[] };
        await route.fulfill({
          json: {
            uploads: files.map(({ name }) => ({ status: 'READY', path: name }))
          }
        });
      } else if (path.endsWith('/files')) {
        await route.fulfill({ json: { path: '', entries: [], nextCursor: null } });
      } else if (path.endsWith('/workspaces')) {
        await route.fulfill({ json: { workspaces: [] } });
      } else {
        throw new Error(`Unexpected fixture HTTP request: ${path}`);
      }
    });
    await visit(page, kind);
    if (kind === 'upload') {
      await page.locator('input[type="file"]').setInputFiles(
        Array.from({ length: 40 }, (_, i) => ({
          name: `file-${i}.txt`,
          mimeType: 'text/plain',
          buffer: Buffer.from('Fixture')
        }))
      );
    } else if (kind === 'node-removal') {
      await page
        .getByRole('row')
        .filter({ hasText: 'W'.repeat(128) })
        .getByRole('button', { name: 'Delete', exact: true })
        .click();
      await expect(page.getByRole('dialog')).toContainText('no longer be accessible');
    } else {
      await page.getByRole('button').first().click();
    }
    const dialog = page.locator('.mar-ui-dialog:visible');
    if (kind === 'mail') await expect(dialog.locator('iframe')).toBeVisible();
    await expectBounded(dialog);
    if (kind === 'registration') {
      await expect(dialog.getByRole('button', { name: 'Register a New Workspace' })).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: 'Register Workspace' })).toBeInViewport();
      await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeInViewport();
    }
    if (kind !== 'quick') await expectScrollableBody(dialog);
    if (kind === 'quick') {
      const input = dialog.getByRole('textbox', { name: 'Quick Open', exact: true });
      for (let i = 0; i < 35; i++) await input.press('ArrowDown');
      await expect(dialog.locator('li[aria-selected="true"]')).toBeInViewport();
      await expect(input).toBeInViewport();
      await expectBounded(dialog);
    }
    await expectSingleScrollRegion(dialog);
    if (kind === 'registration') {
      const register = dialog.getByRole('button', { name: 'Register Workspace' });
      await expect(register).toBeInViewport();
      await expect(register).toBeDisabled();
      await dialog.getByRole('button', { name: 'Select current directory' }).click();
      await expect(register).toBeEnabled();
      const filter = dialog.getByRole('textbox', { name: 'Filter displayed items' });
      await filter.fill('folder');
      await filter.press('Enter');
      await expect(filter).toBeFocused();
      await expect(page.getByLabel('Registered path')).toHaveText('');
      await register.press('Enter');
      await expect(dialog).toHaveCount(0);
      await expect(page.getByLabel('Registered path')).toHaveText('/workspace');
    }
  });
}

for (const [width, theme] of [
  [320, 'daylight'],
  [390, 'dark'],
  [1280, 'daylight']
] as const) {
  test(`Directory picker separates browsing from selection in ${theme} at ${width}px`, async ({
    page
  }, info) => {
    await page.setViewportSize({ width, height: 740 });
    await visit(page, 'registration', theme);
    await page.getByRole('button').first().click();
    const dialog = page.getByRole('dialog', { name: 'Register Workspace' });
    const rows = dialog.locator('.workspace-directory-row');
    const locked = rows.first();
    const entry = locked.locator('.workspace-directory-entry');
    const arrow = locked.getByRole('button', { name: 'Open Skill 1', exact: true });
    const register = dialog.getByRole('button', { name: 'Register Workspace', exact: true });
    await expect(entry).toBeDisabled();
    await expect(entry).toContainText('Outside Allowed Roots');
    await expect(arrow).toBeEnabled();
    await page.mouse.move(0, 0);
    const background = await locked.evaluate((el) => getComputedStyle(el).backgroundColor);
    await entry.hover();
    await expect(locked).toHaveCSS('background-color', background);
    await arrow.hover();
    await expect(locked).not.toHaveCSS('background-color', background);
    await expect(arrow).toBeInViewport({ ratio: 1 });
    await expect(entry.locator('span').filter({ hasText: 'Skill 1' })).toBeInViewport({ ratio: 1 });
    const picker = dialog.locator('.workspace-picker:has(> .workspace-directory-list)');
    expect(await picker.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect(register).toBeDisabled();
    const current = dialog.getByRole('button', { name: 'Select current directory' });
    const second = rows.nth(1).locator('.workspace-directory-entry');
    await page.mouse.move(0, 0);
    const idle = await current.evaluate((el) => getComputedStyle(el).backgroundColor);
    await current.press('Enter');
    await expect(current).toHaveAttribute('aria-pressed', 'true');
    await expect(current).not.toHaveCSS('background-color', idle);
    await second.press('Space');
    await expect(current).toHaveAttribute('aria-pressed', 'false');
    await expect(second).toHaveAttribute('aria-pressed', 'true');
    await expect(rows.nth(1)).toHaveClass(/selected/);
    await expect(register).toBeEnabled();
    await expect(current).toHaveCSS('background-color', idle);
    await expect(second).toBeInViewport({ ratio: 1 });
    await dialog.screenshot({ path: info.outputPath('selection.png') });
    const filter = dialog.getByRole('textbox', { name: 'Filter displayed items' });
    await filter.fill('entry-0');
    await expect(rows).toHaveCount(1);
    await expect(dialog.locator('.workspace-picker-selection')).toContainText('/workspace/entry-1');
    await filter.clear();
    await expect(second).toHaveAttribute('aria-pressed', 'true');
    await register.click();
    await expect(page.getByLabel('Registered path')).toHaveText('/workspace/entry-1');
  });
}

test('Directory picker retains only the chosen path marker after focus leaves in forced colors', async ({
  page
}) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await visit(page, 'registration');
  await page.getByRole('button', { name: 'Open content' }).click();
  const dialog = page.getByRole('dialog', { name: 'Register Workspace' });
  const filter = dialog.getByRole('textbox', { name: 'Filter displayed items' });
  const current = dialog.getByRole('button', { name: 'Select current directory' });
  const row = dialog.locator('.workspace-directory-row').nth(1);
  await current.click();
  await filter.focus();
  await expect(current).toHaveCSS('outline-style', 'solid');
  await expect(row).toHaveCSS('outline-style', 'none');
  await row.locator('.workspace-directory-entry').click();
  await filter.focus();
  await page.mouse.move(0, 0);
  await expect(current).toHaveCSS('outline-style', 'none');
  await expect(row).toHaveCSS('outline-style', 'solid');
});

test('Workspace registration keeps new-directory confirmation separate from submission', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 600 });
  await visit(page, 'registration', 'dark');
  await page.getByRole('button').first().click();
  const registration = page.getByRole('dialog', { name: 'Register Workspace' });
  await registration.getByRole('button', { name: 'New directory', exact: true }).click();
  const directory = page.getByRole('dialog', { name: 'New Directory', exact: true });
  const name = directory.getByRole('textbox', { name: 'Directory Name' });
  await name.fill('new-project');
  await name.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(directory).toBeVisible();
  await expect(name).toBeFocused();
  await name.press('Enter');
  await expect(directory).toHaveCount(0);

  const register = registration.getByRole('button', { name: 'Create and register' });
  await expect(register).toBeEnabled();
  await expect(register).toBeInViewport();
  await expect(page.getByLabel('Registered path')).toHaveText('');
  await registration.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(registration).toHaveCount(0);
  await page.getByRole('button').first().click();
  await expect(registration.getByRole('button', { name: 'Register Workspace' })).toBeDisabled();
  await expect(registration.getByText('new-project', { exact: true })).toHaveCount(0);
});

test('Workspace registration cannot be dismissed while the request is pending', async ({
  page
}) => {
  let finishRequest!: () => void;
  const pendingRequest = new Promise<void>((resolve) => (finishRequest = resolve));
  await page.route('**/api/workspace-registration-fixture', async (route) => {
    await pendingRequest;
    await route.fulfill({ status: 409 });
  });
  try {
    await page.goto(`${fixture.url}dialog-layout.html?kind=registration&defer-registration`);
    await page.getByRole('button').first().click();
    const registration = page.getByRole('dialog', { name: 'Register Workspace' });
    await registration.getByRole('button', { name: 'Select current directory' }).click();
    const register = registration.getByRole('button', { name: 'Register Workspace' });
    await register.click();
    const cancel = registration.getByRole('button', { name: 'Cancel', exact: true });
    await expect(cancel).toBeDisabled();
    await expect(registration.getByRole('button', { name: 'Close this dialog' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.locator('.mar-ui-dialog-overlay[open]').click({ position: { x: 2, y: 2 } });
    await expect(registration).toBeVisible();
    finishRequest();
    await expect(register).toBeEnabled();
    await expect(cancel).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(registration).toHaveCount(0);
    await expect(page.getByLabel('Registered path')).toHaveText('');
  } finally {
    finishRequest();
  }
});

test.describe('Mobile dialog viewport', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Mobile emulation requires Chromium.');
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });

  test('A smaller viewport keeps the open dialog and close action reachable', async ({ page }) => {
    await visit(page, 'details', 'dark');
    await page.getByRole('button', { name: 'Open content' }).tap();
    const dialog = page.locator('.mar-ui-dialog:visible');
    await expectBounded(dialog);
    await page.setViewportSize({ width: 390, height: 360 });
    await expectBounded(dialog);
    await expectScrollableBody(dialog);
    await dialog.getByRole('button', { name: 'Close this dialog' }).tap();
    await expect(dialog).toBeHidden();
  });
});

test('Long MessageBox confirmation scrolls its content without moving the actions', async ({
  page
}) => {
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await visit(page, 'message');
    await page.getByRole('button', { name: 'Open content' }).click();
    const dialog = page.locator('.mar-message-box');
    await expectBounded(dialog);
    const buttons = dialog.locator('.mar-ui-dialog__footer');
    const top = (await buttons.boundingBox())!.y;
    const cancel = (await buttons.getByRole('button', { name: 'Cancel' }).boundingBox())!;
    const confirm = (await buttons.getByRole('button', { name: 'Confirm' }).boundingBox())!;
    expect(confirm.y).toBeCloseTo(cancel.y, 0);
    expect(confirm.x - cancel.x - cancel.width).toBeCloseTo(8, 0);
    await expectScrollableBody(dialog, '.mar-ui-dialog__body');
    expect((await buttons.boundingBox())!.y).toBeCloseTo(top, 0);
    await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
    await expect(dialog).toBeHidden();
  }
});

for (const kind of ['short', 'centered', 'fullscreen', 'file', 'image']) {
  test(`${kind} dialog retains its compact or dedicated preview layout`, async ({ page }) => {
    for (const viewport of [viewports[0]!, viewports[2]!]) {
      await page.setViewportSize(viewport);
      await visit(page, kind);
      await page.getByRole('button', { name: 'Open content' }).click();
      const dialog = page.locator('.mar-ui-dialog:visible');
      if (kind === 'image') await expect(dialog.locator('img')).toHaveJSProperty('complete', true);
      await expectBounded(dialog);
      const bounds = (await dialog.boundingBox())!;
      if (['short', 'centered'].includes(kind)) expect(bounds.height).toBeLessThan(220);
      if (kind === 'short') {
        const title = (await dialog
          .getByRole('heading', { name: 'Content dialog' })
          .boundingBox())!;
        const icon = (await dialog
          .locator('.mar-ui-dialog__close [data-mar-icon="close"]')
          .boundingBox())!;
        expect(title.y + title.height / 2).toBeCloseTo(icon.y + icon.height / 2, 0);
      }
      if (kind === 'centered')
        expect(bounds.y + bounds.height / 2).toBeCloseTo(viewport.height / 2, 0);
      if (kind === 'fullscreen') expect(bounds.height).toBe(viewport.height);
      if (kind === 'file') expect(bounds.height).toBeCloseTo(viewport.height - 32, 0);
    }
  });
}

for (const kind of ['file', 'image'] as const) {
  test(`${kind} preview fades its viewport scrim on close`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.setViewportSize({ width: 390, height: 620 });
    await visit(page, kind);
    const style = await page.addStyleTag({
      content: `
        .mar-ui-dialog-overlay[data-closing],
        .mar-ui-dialog-overlay[data-closing]::backdrop {
          animation-delay: -65ms !important;
          animation-play-state: paused !important;
        }
      `
    });
    const opener = page.getByRole('button', { name: 'Open content' });
    await opener.click();
    const preview = page.getByRole('dialog', {
      name: kind === 'file' ? 'File preview' : 'Image preview'
    });
    await preview
      .getByRole('button', { name: kind === 'file' ? 'Close file' : 'Close this dialog' })
      .click();
    await expect(preview).toHaveAttribute('data-closing', 'true');
    const backdrop = await preview.evaluate((element) => {
      const overlay = element.getBoundingClientRect();
      return {
        fillsViewport: overlay.width === innerWidth && overlay.height === innerHeight,
        scrimOpacity: Number(getComputedStyle(element, '::backdrop').opacity)
      };
    });
    expect(backdrop.fillsViewport).toBe(true);
    expect(backdrop.scrimOpacity).toBeGreaterThan(0);
    expect(backdrop.scrimOpacity).toBeLessThan(1);
    await style.evaluate((element) => (element as HTMLStyleElement).remove());
    await expect(preview).toHaveCount(0);
    await expect(opener).toBeFocused();
  });
}
