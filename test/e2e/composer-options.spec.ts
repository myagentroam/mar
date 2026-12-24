import { expect, test, type Locator } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';

// @test-covers packages/web-core/src/view/composer/ComposerToolbar.vue
// @test-covers packages/web-core/src/service/composer-configuration-service.ts
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/composer-options.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

async function expectMenuInsideViewport(menu: Locator) {
  await expect(menu).toBeVisible();
  await menu.evaluate(async (element) => {
    for (let current: Element | null = element; current; current = current.parentElement) {
      await Promise.allSettled(current.getAnimations().map((animation) => animation.finished));
    }
  });
  await expect
    .poll(() =>
      menu.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return (
          rect.left >= 8 &&
          rect.right <= innerWidth - 8 &&
          rect.top >= 8 &&
          rect.bottom <= innerHeight - 8
        );
      })
    )
    .toBe(true);
}

test('Composer with a Runner selector keeps all three configuration values readable', async ({
  page
}) => {
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      `${fixture.url}composer-options.html?short&compact-names&theme=dark${width < 768 ? '&mobile' : ''}`
    );
    const toolbar = page.locator('.composer-toolbar');
    const labels = toolbar.locator('.mar-ui-select__label');
    await expect(labels).toHaveText(['MAR Agent', 'GPT-6-Luna', 'Auto']);
    const values = await labels.evaluateAll((fields) =>
      fields.map((field) => ({ visible: field.clientWidth, full: field.scrollWidth }))
    );
    for (const [index, value] of values.entries()) {
      // Even the smallest draft must show more than an arrow or a lone ellipsis.
      expect(value.visible).toBeGreaterThanOrEqual(Math.min(32, value.full));
      if (width >= 390 || index === 2) expect(value.visible).toBe(value.full);
    }
    const fields = toolbar.locator('.mar-ui-select__field');
    let last = (await toolbar.locator('.composer-attachment-button').boundingBox())!;
    for (const field of await fields.all()) {
      const box = (await field.boundingBox())!;
      expect(box.x - last.x - last.width).toBeGreaterThanOrEqual(0);
      expect(box.x - last.x - last.width).toBeLessThanOrEqual(6);
      last = box;
    }
    await expect(toolbar.locator('.composer-send-button')).toBeInViewport({ ratio: 1 });
    const runner = fields.first();
    await runner.hover();
    await expect(runner).toHaveCSS('box-shadow', 'none');
    const trigger = runner.getByRole('combobox');
    await trigger.click();
    await expect(page.getByRole('option', { name: 'MAR Agent' })).toBeVisible();
    await trigger.press('Escape');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  }
});

test('Mobile Composer centers enlarged model and permission labels within the action row', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(
    `${fixture.url}composer-options.html?existing-session&short&compact-names&mobile`
  );
  await page.locator('html').evaluate((root) => (root.style.fontSize = '200%'));
  const toolbar = page.locator('.composer-toolbar');
  const plus = (await toolbar.locator('.mar-composer-attachment').boundingBox())!;
  const fields = toolbar.locator('.mar-ui-select__field');
  await expect(fields).toHaveCount(2);
  for (const field of await fields.all()) {
    const box = (await field.boundingBox())!;
    expect(box.height).toBeLessThanOrEqual(plus.height);
    expect(Math.abs(box.y + box.height / 2 - plus.y - plus.height / 2)).toBeLessThan(1);
  }
});

test('Composer keeps Fast, long configuration values and both run actions usable', async ({
  page
}) => {
  for (const width of [320, 360, 390, 768]) {
    await page.setViewportSize({ width, height: 844 });
    const url = `${fixture.url}composer-options.html?existing-session&running&fast&high-usage&theme=dark${width < 768 ? '&mobile' : ''}`;
    await page.goto(url);
    const toolbar = page.locator('.composer-toolbar');
    const access = toolbar.locator('.composer-access-select');
    await access.click();
    await page.getByRole('option', { name: 'Full access', exact: true }).click();
    await expect(access).toContainText('Full access');
    await expect(toolbar.locator('.composer-fast-badge')).toBeVisible();
    const labels = toolbar.locator('.mar-ui-select__label');
    await expect(labels).toHaveCount(2);
    for (const label of await labels.all()) {
      expect(
        await label.evaluate((el) => el.clientWidth),
        `value at ${width}px`
      ).toBeGreaterThanOrEqual(32);
    }
    const controls = toolbar.locator('.composer-attachment-button, .mar-ui-select__field');
    const centers = await controls.evaluateAll((nodes) =>
      nodes.map((node) => {
        const rect = node.getBoundingClientRect();
        return rect.y + rect.height / 2;
      })
    );
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
    const stop = toolbar.locator('.composer-stop-button');
    const send = toolbar.locator('.composer-send-button');
    await expect(stop).toBeInViewport({ ratio: 1 });
    await expect(send).toBeInViewport({ ratio: 1 });
    const a = (await stop.boundingBox())!;
    const b = (await send.boundingBox())!;
    expect(a.y).toBeCloseTo(b.y, 1);
    expect(a.x + a.width).toBeLessThanOrEqual(b.x);
    const height = (await toolbar.boundingBox())!.height;
    await toolbar.locator('.composer-model-effort-select').click();
    await expect(
      page.getByRole('option', {
        name: 'Engineering model 1 with a descriptive configuration name',
        exact: true
      })
    ).toBeVisible();
    await page.goto(`${url}&empty`);
    await expect(stop).toBeVisible();
    await expect(send).toHaveCount(0);
    expect((await toolbar.boundingBox())!.height).toBe(height);
  }
});

test('Composer lists MAR reasoning options from low to high regardless of profile order', async ({
  page
}) => {
  await page.goto(`${fixture.url}composer-options.html?short&unordered-efforts&locale=en-US`);
  await page.locator('.composer-model-effort-select').click();
  const menu = page.locator('[role="listbox"].composer-model-effort-popper:visible');
  const reasoning = menu.getByRole('group', { name: 'Reasoning' });
  await expect(reasoning.getByRole('option')).toHaveText(['low', 'medium', 'high', 'xhigh', 'max']);
  await expect(reasoning.locator('.composer-model-effort-option-selected')).toHaveText('high');
  await expect(page.getByTestId('selected-effort')).toHaveText('high');
  await reasoning.getByRole('option', { name: 'low', exact: true }).click();
  await expect(page.getByTestId('selected-effort')).toHaveText('low');
});

for (const locale of ['en-US', 'zh-CN']) {
  for (const running of [false, true]) {
    test(`Composer keyboard hints use local width (${locale}, ${running ? 'running' : 'idle'})`, async ({
      page
    }, info) => {
      await page.setViewportSize({ width: 1280, height: 844 });
      for (const compact of [true, false]) {
        await page.goto(
          `${fixture.url}composer-options.html?short&locale=${locale}${running ? '&running' : ''}${running && compact ? '&empty' : ''}${compact ? '&compact-names&existing-session' : ''}&theme=${compact ? 'daylight' : 'dark'}`
        );
        const toolbar = page.locator('.composer-toolbar');
        const hint = toolbar.locator('.composer-keyboard-hint');
        await expect(hint).toContainText(locale === 'zh-CN' ? '发送' : 'to send');
        if (running) await expect(hint).toContainText(locale === 'zh-CN' ? '插入消息' : 'to steer');
        for (const width of [960, 840, 760, 681, 680, 560]) {
          await toolbar.evaluate((element, width) => {
            element.style.boxSizing = 'content-box';
            element.style.width = `${width}px`;
          }, width);
          if (width > 680) await expect(hint).toBeVisible();
          else await expect(hint).toBeHidden();
          const layout = await toolbar.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            const items = Array.from(
              element.querySelectorAll<HTMLElement>(
                '.composer-configuration, .composer-context-button, .composer-hint, .composer-stop-button, .composer-send-control'
              )
            )
              .map((item) => item.getBoundingClientRect())
              .filter((item) => item.width > 0);
            return {
              fits: items.every((item) => item.left >= rect.left && item.right <= rect.right + 1),
              separated: items.every(
                (item, index) => index === 0 || item.left >= items[index - 1]!.right
              ),
              scrollWidth: element.scrollWidth,
              clientWidth: element.clientWidth
            };
          });
          expect(layout.fits).toBe(true);
          expect(layout.separated).toBe(true);
          expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth + 1);
          await expect(toolbar.locator('.composer-stop-button')).toHaveCount(running ? 1 : 0);
          await expect(toolbar.locator('.composer-send-button')).toHaveCount(
            running && compact ? 0 : 1
          );
          for (const button of await toolbar
            .locator('.composer-send-button, .composer-stop-button')
            .all()) {
            await expect(button).toBeEnabled();
            expect((await button.boundingBox())!.width).toBe(24);
          }
          if (compact && width === 760)
            await toolbar.screenshot({
              path: info.outputPath(`keyboard-hint-${locale}-${running ? 'running' : 'idle'}.png`)
            });
        }
      }
    });
  }

  test(`Composer keeps hints hidden during submission and the sending control busy (${locale})`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.goto(`${fixture.url}composer-options.html?short&submitting&locale=${locale}`);
    const toolbar = page.locator('.composer-toolbar');
    for (const width of [840, 681, 680, 560]) {
      await toolbar.evaluate((element, width) => {
        element.style.boxSizing = 'content-box';
        element.style.width = `${width}px`;
      }, width);
      await expect(toolbar.locator('.composer-keyboard-hint')).toBeHidden();
      await expect(toolbar.getByRole('status')).toHaveCount(0);
      await expect(toolbar.locator('.composer-send-button')).toHaveAttribute('aria-busy', 'true');
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(
      `${fixture.url}composer-options.html?short&compact-names&mobile&running&empty&locale=${locale}`
    );
    await expect(toolbar.locator('.composer-keyboard-hint')).toHaveCount(0);
    await expect(toolbar.locator('.composer-stop-button')).toBeEnabled();
    await expect(toolbar.locator('.composer-send-button')).toHaveCount(0);
  });
}

for (const width of [1280, 390]) {
  for (const theme of ['daylight', 'dark']) {
    test(`Composer action buttons keep balanced vertical space (${width}, ${theme})`, async ({
      page
    }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        `${fixture.url}composer-options.html?short&running&theme=${theme}${width < 768 ? '&mobile' : ''}`
      );
      const toolbar = page.locator('.composer-toolbar');
      await expect(toolbar).toBeVisible();
      const padding = await toolbar.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          top: parseFloat(style.paddingTop),
          bottom: parseFloat(style.paddingBottom),
          rootFont: parseFloat(getComputedStyle(document.documentElement).fontSize)
        };
      });
      const expectedPadding = width >= 768 ? 4 : padding.rootFont * 0.18;
      expect(padding.top).toBeCloseTo(expectedPadding, 1);
      expect(padding.bottom).toBeCloseTo(expectedPadding, 1);
      const toolbarBounds = (await toolbar.boundingBox())!;
      for (const selector of ['.composer-send-button', '.composer-stop-button']) {
        const button = toolbar.locator(selector);
        await expect(button).toBeEnabled();
        const bounds = (await button.boundingBox())!;
        expect(bounds.width).toBe(width >= 768 ? 24 : 36);
        expect(bounds.height).toBe(width >= 768 ? 24 : 36);
        if (width < 768) {
          await expect(button).toHaveCSS('background-clip', 'padding-box');
          await expect(button).toHaveCSS('border-width', '4px');
          await expect(button).toHaveCSS('border-color', 'rgba(0, 0, 0, 0)');
          expect(bounds.width - 2 * 4).toBe(28);
        }
        if (width >= 768) {
          expect(bounds.y - toolbarBounds.y).toBeGreaterThanOrEqual(4);
          expect(
            toolbarBounds.y + toolbarBounds.height - bounds.y - bounds.height
          ).toBeGreaterThanOrEqual(4);
        }
      }
      await toolbar.screenshot({ path: info.outputPath('composer-action-spacing.png') });
    });
  }
}

for (const theme of ['daylight', 'dark']) {
  test(`Composer send uses a contrasting activity fill while feedback stays neutral in ${theme}`, async ({
    page
  }, info) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const url = `${fixture.url}composer-options.html?short&compact-names&theme=${theme}${width < 768 ? '&mobile' : ''}`;
      await page.goto(`${url}&running`);
      const toolbar = page.locator('.composer-toolbar');
      const send = toolbar.locator('.composer-send-button');
      const stop = toolbar.locator('.composer-stop-button');
      const context = toolbar.getByRole('button', { name: '42% used' }).locator('i');
      await expect(send).toBeEnabled();
      const sendIconWidth = await send
        .locator('[data-mar-icon="send"]')
        .evaluate((icon) => parseFloat(getComputedStyle(icon).width));
      const sendButtonSize = await send.evaluate((button) => {
        const { width, height } = button.getBoundingClientRect();
        return { width, height };
      });
      const tokens = await page.locator('html').evaluate((root) => {
        const style = getComputedStyle(root);
        return Object.fromEntries(
          [
            'fill-soft',
            'text-disabled',
            'text-secondary',
            'control-color-danger',
            'conversation-activity-fg'
          ].map((token) => [token, style.getPropertyValue(`--mar-${token}`).trim()])
        );
      });
      await toolbar.screenshot({ path: info.outputPath(`composer-${theme}-${width}.png`) });
      const color = (locator: Locator, property: 'color' | 'backgroundColor' | 'borderTopColor') =>
        locator
          .evaluate((element, property) => getComputedStyle(element)[property], property)
          .then(resolvedColorToHex);
      const usageFill = () =>
        context
          .evaluate((element) => {
            const gradient = getComputedStyle(element).backgroundImage;
            return gradient.match(/^conic-gradient\((rgb\([^)]+\)) 42%,/u)?.[1];
          })
          .then((fill) => (fill ? resolvedColorToHex(fill) : undefined));
      const expectEdge = async (button: Locator, expected: string) => {
        if (width >= 768) await expect.poll(() => color(button, 'borderTopColor')).toBe(expected);
        else
          await expect
            .poll(() =>
              button
                .evaluate(
                  (element) =>
                    getComputedStyle(element).boxShadow.match(/(?:rgba?|color)\([^)]+\)/u)?.[0]
                )
                .then((value) => value && resolvedColorToHex(value))
            )
            .toBe(expected);
      };
      const expectSendColors = async (fill: string, foreground: string) => {
        const expectedFill = await send.evaluate((element, cssColor) => {
          const probe = document.createElement('span');
          probe.style.backgroundColor = cssColor;
          element.append(probe);
          const { backgroundColor } = getComputedStyle(probe);
          probe.remove();
          return backgroundColor;
        }, fill);
        await expect
          .poll(() => color(send, 'backgroundColor'))
          .toBe(resolvedColorToHex(expectedFill));
        await expectEdge(send, resolvedColorToHex(expectedFill));
        await expect.poll(() => color(send, 'color')).toBe(foreground);
      };
      const builtinFill = theme === 'daylight' ? '#005fd6' : '#2472d4';
      await expectSendColors(builtinFill, '#ffffff');
      await expect.poll(usageFill).toBe(tokens['conversation-activity-fg']);
      await page
        .locator('html')
        .evaluate((root) => root.style.setProperty('--mar-conversation-activity-fg', '#ff00ff'));
      await expectSendColors(builtinFill, '#ffffff');
      await expect.poll(usageFill).toBe('#ff00ff');
      await expect.poll(() => color(stop, 'color')).toBe(tokens['control-color-danger']);
      const expectStopFill = async () => {
        const expected = await stop.evaluate((button) => {
          const probe = document.createElement('span');
          probe.style.backgroundColor =
            'color-mix(in srgb, var(--mar-color-danger-bg) 82%, var(--mar-control-color-danger))';
          button.append(probe);
          const value = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return value;
        });
        await expectEdge(stop, resolvedColorToHex(expected));
        await expect.poll(() => color(stop, 'backgroundColor')).toBe(resolvedColorToHex(expected));
      };
      await expectStopFill();
      const legacy = theme === 'dark';
      const fill = legacy ? '#8ac7ff' : '#1565c0';
      const foreground = legacy ? '#000000' : '#ffffff';
      const tint = legacy ? '#ffffff' : '#000000';
      await page.evaluate(
        async ({ modulePath, colors }) => {
          const { createThemePreferenceService } = await import(modulePath);
          const service = createThemePreferenceService();
          for (const [key, value] of Object.entries(colors))
            if (value) document.documentElement.style.setProperty(key, value);
          document.documentElement.style.setProperty(
            '--mar-conversation-activity-fill',
            colors['--mar-conversation-activity-fill'] ?? colors['--mar-conversation-activity-fg']
          );
          service.paletteRevision.value++;
        },
        {
          modulePath: '/packages/web-core/src/service/theme-preference-service.ts',
          colors: legacy
            ? { '--mar-conversation-activity-fg': fill }
            : {
                '--mar-bg-page': '#f8fbff',
                '--mar-conversation-activity-fg': '#8ac7ff',
                '--mar-conversation-activity-fill': fill
              }
        }
      );
      await expectSendColors(fill, foreground);
      await page.locator('html').evaluate((root) => {
        root.style.setProperty('--mar-ui-color-danger-bg', '#411322');
        root.style.setProperty('--mar-ui-control-color-danger', '#ff99aa');
      });
      await expectStopFill();
      await expect.poll(usageFill).toBe('#8ac7ff');
      if (width >= 768) {
        await send.hover();
        await expectSendColors(`color-mix(in srgb, ${fill} 92%, ${tint})`, foreground);
        await page.mouse.down();
        try {
          await expectSendColors(`color-mix(in srgb, ${fill} 84%, ${tint})`, foreground);
        } finally {
          await page.mouse.move(0, 0);
          await page.mouse.up();
        }
      }
      await page.goto(`${url}&empty`);
      await expect(send).toBeDisabled();
      await expect.poll(() => color(send, 'backgroundColor')).toBe(tokens['fill-soft']);
      await expect.poll(() => color(send, 'color')).toBe(tokens['text-disabled']);
      await page.goto(`${url}&submitting`);
      await page
        .locator('html')
        .evaluate((root) => root.style.setProperty('--mar-conversation-activity-fill', '#ff00ff'));
      await expect(send).toBeDisabled();
      await expect(send).toHaveAttribute('aria-busy', 'true');
      await expect.poll(() => color(send, 'backgroundColor')).toBe(tokens['fill-soft']);
      const spinner = send.locator('[data-mar-icon="loading-action"]');
      await expect.poll(() => color(spinner, 'color')).toBe(tokens['text-secondary']);
      const spinnerWidth = await spinner.evaluate((icon) =>
        parseFloat(getComputedStyle(icon).width)
      );
      expect(spinnerWidth / sendIconWidth).toBeCloseTo(0.8, 1);
      expect(await send.boundingBox()).toMatchObject(sendButtonSize);
      await toolbar.screenshot({
        path: info.outputPath(`composer-sending-${theme}-${width}.png`),
        animations: 'disabled'
      });
    }
  });
}

for (const [width, theme, hoverColor] of [
  [1280, 'dark', 'rgba(255, 255, 255, 0.1)'],
  [1280, 'daylight', 'rgba(0, 95, 214, 0.08)'],
  [390, 'daylight', 'rgba(0, 95, 214, 0.08)']
] as const) {
  test(`Permission trigger matches the model trigger (${width}, ${theme})`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      `${fixture.url}composer-options.html?short&compact-names&existing-session&theme=${theme}${width < 768 ? '&mobile' : ''}`
    );
    const model = page.locator('.composer-model-effort-select .mar-ui-select__field');
    const modelControl = model.getByRole('combobox');
    const access = page.locator('.composer-access-select .mar-ui-select__field');
    const control = access.getByRole('combobox', { name: 'Access' });
    const modelBox = (await model.boundingBox())!;
    const accessBox = (await access.boundingBox())!;
    const gap = accessBox.x - modelBox.x - modelBox.width;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(6);
    const arrowStyle = (field: Locator) =>
      field.locator('[data-mar-icon="chevron-down"]').evaluate((icon) => {
        const { width, height, color } = getComputedStyle(icon);
        const label = icon
          .closest('.mar-ui-select__field')!
          .querySelector('.mar-ui-select__label')!;
        const text = document.createRange();
        text.selectNodeContents(label);
        return {
          width,
          height,
          color,
          gap: icon.getBoundingClientRect().left - text.getBoundingClientRect().right
        };
      });
    const { gap: accessGap, ...accessArrowStyle } = await arrowStyle(access);
    const { gap: modelGap, ...modelArrowStyle } = await arrowStyle(model);
    expect(accessArrowStyle).toEqual(modelArrowStyle);
    expect(Math.abs(accessGap - modelGap)).toBeLessThanOrEqual(1);
    await expect(access).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(access).toHaveCSS('box-shadow', 'none');
    await model.hover();
    await expect(model).toHaveCSS('background-color', hoverColor);
    await page
      .locator('.composer-toolbar')
      .screenshot({ path: testInfo.outputPath('model-hover.png') });
    await modelControl.click();
    await page.mouse.move(0, 0);
    await expect(modelControl).toHaveAttribute('aria-expanded', 'true');
    await expect(model).toHaveCSS('background-color', hoverColor);
    await modelControl.press('Escape');
    await expect(modelControl).toHaveAttribute('aria-expanded', 'false');
    await access.hover();
    await expect(access).toHaveCSS('background-color', hoverColor);
    await expect(access).toHaveCSS('box-shadow', 'none');
    await page.mouse.move(0, 0);

    await modelControl.press('Tab');
    await expect(control).toBeFocused();
    await expect(access).toHaveCSS('outline-style', 'solid');
    await expect(access).toHaveCSS('outline-width', '2px');
    await control.press('Enter');
    const menu = page.locator('[role="listbox"].composer-access-popper');
    await expectMenuInsideViewport(menu);
    await expect(access).toHaveCSS('background-color', hoverColor);
    await expect(access).toHaveCSS('box-shadow', 'none');
    await control.press('End');
    await control.press('Enter');
    await expect(menu).toBeHidden();
    const label = access.locator('.mar-ui-select__label');
    await expect(label).toHaveText('Full access');
    expect(await label.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true
    );
  });
}

for (const [width, height, theme, top] of [
  [1280, 844, 'daylight', false],
  [390, 844, 'dark', false],
  [320, 360, 'daylight', true]
] as const) {
  test(`Composer menus inset each column and keep local scrolling (${width}x${height}, ${theme})`, async ({
    page
  }, info) => {
    await page.setViewportSize({ width, height });
    await page.goto(
      `${fixture.url}composer-options.html?theme=${theme}${width < 768 ? '&mobile' : ''}${top ? '&top' : ''}`
    );
    for (const kind of ['runner', 'access', 'model-effort']) {
      await page.locator(`.composer-${kind}-select`).click();
      const menu = page.locator(`[role="listbox"].composer-${kind}-popper:visible`);
      await expectMenuInsideViewport(menu);
      const menuBounds = (await menu.boundingBox())!;
      const edges = await menu.evaluate((element) => {
        const style = getComputedStyle(element);
        return [parseFloat(style.borderLeftWidth), parseFloat(style.borderRightWidth)] as const;
      });
      if (kind === 'model-effort') {
        const modelGroup = menu.getByRole('group', { name: 'Model' });
        const effortGroup = menu.getByRole('group', { name: 'Reasoning' });
        const modelBounds = (await modelGroup.boundingBox())!;
        const effortBounds = (await effortGroup.boundingBox())!;
        expect(modelBounds.x - menuBounds.x).toBeCloseTo(edges[0], 0);
        expect(menuBounds.x + menuBounds.width - effortBounds.x - effortBounds.width).toBeCloseTo(
          edges[1],
          0
        );
        expect(modelBounds.x + modelBounds.width).toBeLessThanOrEqual(effortBounds.x + 1);
        expect(Math.abs(modelBounds.y - effortBounds.y)).toBeLessThan(1);
        if (height > 400) expect((await menu.boundingBox())!.height).toBeGreaterThan(400);
        const scroll = modelGroup.locator('.mar-ui-scrollbar');
        for (const group of [modelGroup, effortGroup]) {
          const insets = await group
            .getByRole('option')
            .first()
            .evaluate((option) => {
              const list = option.parentElement!;
              const listRect = list.getBoundingClientRect();
              const row = option.getBoundingClientRect();
              return [
                row.left - listRect.left,
                listRect.left + list.clientWidth - row.right
              ] as const;
            });
          expect(insets[0]).toBeCloseTo(5, 0);
          expect(Math.abs(insets[1] - 5)).toBeLessThan(1); // clientWidth is rounded to whole pixels.
          const heading = group.locator('.mar-ui-option-group__label');
          const label = group.getByRole('option').first().locator('.mar-ui-option__content');
          const headingStart = await heading.evaluate(
            (el) => el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft)
          );
          expect((await label.boundingBox())!.x).toBeCloseTo(headingStart, 0);
        }
        expect(
          await scroll.evaluate((element) => element.scrollHeight > element.clientHeight)
        ).toBe(true);
        await expect(scroll).toHaveCSS('overflow-y', 'auto');
        expect(
          await scroll.evaluate((element) => {
            element.scrollTop = 16;
            return element.scrollTop;
          })
        ).toBeGreaterThan(0);
        await page.screenshot({ path: info.outputPath('model-menu.png'), animations: 'disabled' });
        if (height < 400) {
          await page.setViewportSize({ width, height: 240 });
          await expectMenuInsideViewport(menu);
        }
        const last = menu.getByRole('option', {
          name: 'Engineering model 32 with a descriptive configuration name',
          exact: true
        });
        const effortTop = (await effortGroup.boundingBox())!.y;
        await last.scrollIntoViewIfNeeded();
        expect((await effortGroup.boundingBox())!.y).toBe(effortTop);
        await expectMenuInsideViewport(menu);
        expect(await scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        await last.click();
        await expect(page.getByTestId('selected-model')).toHaveText('model-31');
        await page.locator('.composer-model-effort-select').click();
        await expect(last).toBeInViewport();
        await page.keyboard.press('ArrowDown');
        await expect(
          menu.getByRole('option').filter({ hasText: /^Engineering model 1 with/ })
        ).toHaveClass(/mar-ui-option--active/);
        await page.keyboard.press('ArrowUp');
        await expect(last).toHaveClass(/mar-ui-option--active/);
        await expect(last).toBeInViewport();
        await page.keyboard.press('ArrowRight');
        await expect(menu.getByRole('option', { name: 'medium', exact: true })).toHaveClass(
          /mar-ui-option--active/
        );
        await page.keyboard.press('ArrowLeft');
        await expect(last).toHaveClass(/mar-ui-option--active/);
        await page.keyboard.press('Tab');
        await expect(menu.getByRole('option', { name: 'medium', exact: true })).toBeInViewport();
        await page.keyboard.press('Tab');
        await expect(last).toBeInViewport();
        await page.keyboard.press('Home');
        await expect(modelGroup.getByRole('option').first()).toHaveClass(/mar-ui-option--active/);
        await page.keyboard.press('End');
        await expect(last).toHaveClass(/mar-ui-option--active/);
        await page.keyboard.press('Escape');
        await expect(menu).toBeHidden();
        expect(
          await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)
        ).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true
        );
      } else {
        const option = (await menu.getByRole('option').first().boundingBox())!;
        expect(option.x - menuBounds.x).toBeCloseTo(edges[0] + 5, 0);
        expect(menuBounds.x + menuBounds.width - option.x - option.width).toBeCloseTo(
          edges[1] + 5,
          0
        );
        if (kind === 'access') {
          const field = page.locator('.composer-access-select .mar-ui-select__field');
          expect(menuBounds.width).toBeGreaterThan((await field.boundingBox())!.width);
          const fullAccess = menu.getByText('Full access', { exact: true });
          expect(await fullAccess.evaluate((label) => label.scrollWidth <= label.clientWidth)).toBe(
            true
          );
        }
        await page.keyboard.press('Escape');
        await expect(menu).toBeHidden();
      }
    }
  });
}

for (const [width, theme] of [
  [1280, 'daylight'],
  [1280, 'dark'],
  [390, 'daylight']
] as const) {
  test(`Short model names keep the two-column menu content-sized (${width}, ${theme})`, async ({
    page
  }, info) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      `${fixture.url}composer-options.html?compact-names&short&theme=${theme}${width < 768 ? '&mobile' : ''}`
    );
    await page.locator('.composer-model-effort-select').click();
    const menu = page.locator('[role="listbox"].composer-model-effort-popper:visible');
    await expectMenuInsideViewport(menu);
    const surface = menu;
    await expect(surface).toHaveCSS('border-top-width', '1px');
    await expect(surface).toHaveCSS(
      'border-top-color',
      theme === 'daylight' ? 'rgba(0, 0, 0, 0.07)' : 'rgba(255, 255, 255, 0.1)'
    );
    await expect(surface).toHaveCSS('box-shadow', /0px 4px 12px/u);
    const models = menu.getByRole('group', { name: 'Model' });
    const sizes = await models.evaluate((element) => {
      const options = Array.from(element.querySelectorAll('[role="option"]'));
      const contentWidths = options.map((option) => {
        const label = option.querySelector('.mar-ui-option__content')!;
        const range = document.createRange();
        range.selectNodeContents(label);
        const style = getComputedStyle(option);
        return {
          label: range.getBoundingClientRect().width,
          padded:
            range.getBoundingClientRect().width +
            parseFloat(style.paddingLeft) +
            parseFloat(style.paddingRight)
        };
      });
      return {
        column: element.getBoundingClientRect().width,
        widestLabel: Math.max(...contentWidths.map((width) => width.label)),
        widestOption: Math.max(...contentWidths.map((width) => width.padded))
      };
    });
    expect(sizes.widestLabel).toBeGreaterThan(0);
    expect(sizes.column).toBeGreaterThan(sizes.widestLabel);
    expect(sizes.column).toBeCloseTo(sizes.widestOption + 2 * 5, 0);
    await page.screenshot({
      path: info.outputPath('compact-model-menu.png'),
      animations: 'disabled'
    });
    await menu.getByRole('option', { name: 'GPT-6.1-Sol Fast', exact: true }).click();
    await expect(page.getByTestId('selected-model')).toHaveText('model-2');
    await expect(page.getByTestId('selected-effort')).toHaveText('medium');
  });
}

for (const kind of ['model', 'effort']) {
  test(`Composer keeps a single column when only ${kind} is available`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 600 });
    await page.goto(`${fixture.url}composer-options.html?single=${kind}&mobile`);
    await page.locator('.composer-model-effort-select').click();
    const menu = page.locator('[role="listbox"].composer-model-effort-popper:visible');
    await expectMenuInsideViewport(menu);
    await expect(menu.getByRole('group')).toHaveCount(1);
    await page.keyboard.press('End');
    await expect(menu.getByRole('option').last()).toBeInViewport();
    await page.keyboard.press('Enter');
    await expect(menu).toBeHidden();
    await expect(
      page.getByTestId(kind === 'model' ? 'selected-model' : 'selected-effort')
    ).toHaveText(kind === 'model' ? 'model-31' : 'ultra');
  });
}

for (const open of [false, true]) {
  test(`Keyboard selection follows refreshed model order (${open ? 'open' : 'closed'} menu)`, async ({
    page
  }) => {
    await page.goto(`${fixture.url}composer-options.html?dynamic`);
    const trigger = page.locator('.composer-model-effort-select');
    if (open) await trigger.click();
    // The fixture button simulates a background profile refresh without moving input focus.
    await page.getByRole('button', { name: 'Reverse models' }).dispatchEvent('click');
    if (!open) await trigger.click();
    const menu = page.locator('[role="listbox"].composer-model-effort-popper:visible');
    const models = menu.getByRole('group', { name: 'Model' });
    await expect(models.getByRole('option').first()).toHaveText(
      'Engineering model 32 with a descriptive configuration name'
    );
    await page.keyboard.press('ArrowRight');
    await expect(menu.getByRole('option', { name: 'medium', exact: true })).toHaveClass(
      /mar-ui-option--active/
    );
    await page.keyboard.press('ArrowLeft');
    await expect(models.getByRole('option').last()).toHaveClass(/mar-ui-option--active/);
    await page.keyboard.press('Home');
    await expect(models.getByRole('option').first()).toHaveClass(/mar-ui-option--active/);
    await page.keyboard.press('End');
    await expect(models.getByRole('option').last()).toHaveClass(/mar-ui-option--active/);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('selected-model')).toHaveText('model-0');
    await expect(page.getByTestId('selected-effort')).toHaveText('medium');
  });
}

test('Touch selection keeps the other column value and short menus stay compact', async ({
  browser
}, info) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 720 },
    hasTouch: true,
    isMobile: true
  });
  try {
    const page = await context.newPage();
    await page.goto(`${fixture.url}composer-options.html?mobile&short&theme=dark`);
    const trigger = page.locator('.composer-model-effort-select');
    await trigger.tap();
    const menu = page.locator('[role="listbox"].composer-model-effort-popper:visible');
    await expectMenuInsideViewport(menu);
    // One header, six touch rows, the bottom inset and both outer edges.
    expect((await menu.boundingBox())!.height).toBeCloseTo(32 + 6 * 38 + 5 + 2, 0);
    const columns = menu.getByRole('group').locator('.mar-ui-scrollbar');
    for (const column of await columns.all())
      expect(await column.evaluate((element) => element.scrollHeight <= element.clientHeight)).toBe(
        true
      );
    await menu.getByRole('option', { name: 'high', exact: true }).tap();
    await expect(page.getByTestId('selected-effort')).toHaveText('high');
    await expect(page.getByTestId('selected-model')).toHaveText('model-0');
    await trigger.tap();
    await menu
      .getByRole('option', {
        name: 'Engineering model 3 with a descriptive configuration name',
        exact: true
      })
      .tap();
    await expect(page.getByTestId('selected-effort')).toHaveText('high');
    await expect(page.getByTestId('selected-model')).toHaveText('model-2');
    await trigger.tap();
    await expectMenuInsideViewport(menu);
    await expect(menu.locator('.composer-model-effort-option-selected')).toHaveCount(2);
    await page.screenshot({
      path: info.outputPath('short-model-menu.png'),
      animations: 'disabled'
    });
  } finally {
    await context.close();
  }
});
