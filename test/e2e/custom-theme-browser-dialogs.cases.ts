import { colorContrast, applyTheme, applyColors } from './support/custom-theme-browser-fixture.js';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';
import { expect, test, type Locator } from '@playwright/test';

const componentAliases = {
  '--mar-ui-control-primary-bg': '--mar-control-primary-bg',
  '--mar-ui-control-primary-fg': '--mar-control-primary-fg',
  '--mar-ui-control-focus': '--mar-control-focus',
  '--mar-ui-bg-panel': '--mar-bg-panel',
  '--mar-ui-text-primary': '--mar-text-primary',
  '--mar-ui-text-secondary': '--mar-text-secondary',
  '--mar-ui-border-default': '--mar-border-default',
  '--mar-ui-message-surface': '--mar-control-bg-color-overlay'
};
async function expectMessageThemeTokens(message: Locator, iconToken: string): Promise<void> {
  const actual = await message.evaluate((element, statusToken) => {
    const root = getComputedStyle(document.documentElement);
    const surface = getComputedStyle(element);
    const content = element.querySelector('.mar-message-text');
    const icon = element.querySelector('.mar-ui-message__icon');
    if (!content || !icon) throw new Error('Message content or icon is missing');
    const colorForToken = (token: string): string => {
      const probe = document.createElement('span');
      probe.style.cssText = 'position: fixed; visibility: hidden;';
      probe.style.color = `var(${token})`;
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
    return {
      background: surface.backgroundColor,
      backgroundToken: colorForToken('--mar-control-bg-color-overlay'),
      border: surface.borderTopColor,
      borderToken: colorForToken('--mar-overlay-border'),
      radius: surface.borderRadius,
      radiusToken: root.getPropertyValue('--mar-radius-surface').trim(),
      text: getComputedStyle(content).color,
      textToken: colorForToken('--mar-text-primary'),
      fontSize: getComputedStyle(content).fontSize,
      bodyToken: root.getPropertyValue('--mar-font-size-body').trim(),
      iconColor: getComputedStyle(icon).color,
      statusColor: colorForToken(statusToken)
    };
  }, iconToken);

  expect(resolvedColorToHex(actual.background)).toBe(resolvedColorToHex(actual.backgroundToken));
  expect(resolvedColorToHex(actual.border)).toBe(resolvedColorToHex(actual.borderToken));
  expect(actual.radius).toBe(actual.radiusToken);
  expect(resolvedColorToHex(actual.text)).toBe(resolvedColorToHex(actual.textToken));
  expect(actual.fontSize).toBe(actual.bodyToken);
  expect(resolvedColorToHex(actual.iconColor)).toBe(resolvedColorToHex(actual.statusColor));
}
async function expectMessageIconAlignment(message: Locator): Promise<void> {
  const offsets = await message.evaluate((element) => {
    const content = element.querySelector('.mar-message-text');
    const statusIcon = element.querySelector('.mar-ui-message__icon');
    const closeIcon = element.querySelector('.mar-message-close .mar-icon');
    if (!content || !statusIcon || !closeIcon)
      throw new Error('Message feedback layout is missing');
    const messageRect = element.getBoundingClientRect();
    const contentRect = content.getBoundingClientRect();
    const statusRect = statusIcon.getBoundingClientRect();
    const innerLeft =
      messageRect.left + Number.parseFloat(getComputedStyle(element).borderLeftWidth);
    const lineHeight = Number.parseFloat(getComputedStyle(content).lineHeight);
    const firstLineCenter = contentRect.y + lineHeight / 2;
    const centerY = (rect: DOMRect) => rect.y + rect.height / 2;
    return {
      status: centerY(statusRect) - firstLineCenter,
      statusInline: statusRect.left - innerLeft - (contentRect.left - statusRect.right),
      close: centerY(closeIcon.getBoundingClientRect()) - firstLineCenter
    };
  });
  expect(Math.abs(offsets.status)).toBeLessThanOrEqual(1);
  expect(Math.abs(offsets.statusInline)).toBeLessThanOrEqual(1);
  expect(Math.abs(offsets.close)).toBeLessThanOrEqual(1);
}
for (const [scheme, width] of [
  ['Dark', 1280],
  ['Light', 390]
] as const) {
  test(`Calendar confirmation uses a text button and restores focus in ${scheme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    if (scheme === 'Light') {
      await applyTheme(page, 'Light');
    }
    const input = page.getByPlaceholder('Single date field', { exact: true });
    await input.click();
    const calendar = page.getByRole('dialog', { name: 'Calendar', exact: true });
    const confirm = calendar.getByRole('button', { name: 'Confirm', exact: true });
    await expect(confirm).toBeDisabled();
    await expect(confirm).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(confirm).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
    const day = calendar.locator('[data-day][data-outside="false"]').first();
    await day.click();
    await expect(confirm).toBeEnabled();
    await expect(confirm).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(confirm).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
    await calendar.screenshot({
      path: testInfo.outputPath(`calendar-confirm-${scheme.toLowerCase()}.png`)
    });
    await day.press('Tab');
    await expect(confirm).toBeFocused();
    await expect(confirm).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Enter');
    await expect(calendar).toBeHidden();
    await expect(input).toBeFocused();
  });

  test(`Standard fields share their boundary and preserve states in ${scheme} at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    if (scheme === 'Light') await applyTheme(page, 'Light');
    const fields = page.getByRole('region', { name: 'Standard field boundaries' });
    const tokenShadow = (token: string) =>
      fields.evaluate((element, name) => {
        const probe = document.createElement('span');
        probe.style.boxShadow = `0 0 0 1px var(${name}) inset`;
        element.append(probe);
        const shadow = getComputedStyle(probe).boxShadow;
        probe.remove();
        return shadow;
      }, token);
    const wrapper = (field: Locator) =>
      field.locator(
        'xpath=ancestor::*[contains(concat(" ",normalize-space(@class)," ")," mar-ui-input ") or contains(@class,"mar-ui-select__field") or contains(@class,"mar-ui-input-number") or contains(@class,"mar-ui-cascader__field") or contains(@class,"mar-ui-date-picker__field") or contains(@class,"mar-ui-time-picker__field")][1]'
      );
    const check = async () => {
      await page.mouse.move(-1, -1);
      const shadow = await tokenShadow('--mar-border-default');
      const border = await fields.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.borderTop = '1px solid var(--mar-border-default)';
        element.append(probe);
        const result = getComputedStyle(probe).borderTopColor;
        probe.remove();
        return result;
      });
      for (const field of [
        fields.getByRole('textbox', { name: 'Text field', exact: true }),
        fields.getByRole('textbox', { name: 'Textarea field', exact: true }),
        fields.getByRole('combobox', { name: 'Select field', exact: true }),
        fields.getByRole('combobox', { name: 'Time select field', exact: true })
      ])
        await expect(wrapper(field)).toHaveCSS('box-shadow', shadow);
      for (const field of [
        fields.getByRole('spinbutton', { name: 'Number field', exact: true }),
        ...['Cascader field', 'Single date field', 'Start date', 'Single time field'].map(
          (placeholder) => fields.getByPlaceholder(placeholder, { exact: true })
        )
      ]) {
        await expect(wrapper(field)).toHaveCSS('border-top-width', '1px');
        await expect(wrapper(field)).toHaveCSS('border-top-color', border);
      }
      const disabledColors = await fields.evaluate((element) => {
        const probe = document.createElement('span');
        probe.style.borderTop = '1px solid var(--mar-border-subtle)';
        probe.style.backgroundColor = 'var(--mar-fill-soft)';
        element.append(probe);
        const style = getComputedStyle(probe);
        const colors = { border: style.borderTopColor, fill: style.backgroundColor };
        probe.remove();
        return colors;
      });
      for (const input of [
        fields.getByRole('textbox', { name: 'Disabled text field' }),
        fields.getByRole('textbox', { name: 'Text field in disabled fieldset' }),
        fields.getByRole('textbox', { name: 'Disabled textarea field' }),
        fields.getByRole('combobox', { name: 'Disabled field' }),
        fields.getByRole('combobox', { name: 'Disabled time select field' })
      ]) {
        await expect(input).toBeDisabled();
        const frame = wrapper(input);
        await frame.hover();
        await expect(frame).toHaveCSS('box-shadow', await tokenShadow('--mar-border-subtle'));
        await expect(frame).toHaveCSS('background-color', disabledColors.fill);
      }
      for (const field of [
        ...[
          'Disabled start date',
          'Disabled single date',
          'Disabled time field',
          'Disabled cascader field'
        ].map((placeholder) => fields.getByPlaceholder(placeholder, { exact: true })),
        fields.getByRole('spinbutton', { name: 'Disabled number field' })
      ]) {
        await expect(field).toBeDisabled();
        await expect(wrapper(field)).toHaveCSS('border-top-color', disabledColors.border);
        await expect(wrapper(field)).toHaveCSS('background-color', disabledColors.fill);
        await wrapper(field).hover();
        await expect(wrapper(field)).toHaveCSS('border-top-color', disabledColors.border);
      }
      await expect(fields.getByPlaceholder('Disabled single date', { exact: true })).toHaveCSS(
        'cursor',
        'not-allowed'
      );
      const enabledInput = fields.getByRole('textbox', { name: 'Text field', exact: true });
      await enabledInput.hover();
      await expect(wrapper(enabledInput)).toHaveCSS(
        'box-shadow',
        await tokenShadow('--mar-input-border-hover')
      );
      await enabledInput.focus();
      await expect(wrapper(enabledInput)).toHaveCSS(
        'box-shadow',
        await tokenShadow('--mar-input-border-focus')
      );
      await enabledInput.blur();
      const addOn = fields.getByRole('button', { name: 'Field add-on' });
      await addOn.hover();
      await addOn.focus();
      await expect(wrapper(addOn)).toHaveCSS('box-shadow', shadow);
      await addOn.blur();
      const validSelect = fields.getByRole('combobox', { name: 'Select field', exact: true });
      await validSelect.click();
      await expect(wrapper(validSelect)).toHaveCSS(
        'box-shadow',
        await tokenShadow('--mar-input-border-focus')
      );
      await validSelect.press('Escape');
      for (const input of [
        fields.getByRole('textbox', { name: 'Invalid text field' }),
        fields.getByRole('combobox', { name: 'Invalid field' })
      ]) {
        await expect(input).toHaveAttribute('aria-invalid', 'true');
        await input.focus();
        await expect(wrapper(input)).toHaveCSS(
          'box-shadow',
          await tokenShadow('--mar-control-color-danger')
        );
        await input.blur();
      }
      await expect(fields.getByText('Select a date range', { exact: true })).toBeVisible();
    };
    await check();
    await page.mouse.move(0, 0);
    await fields.screenshot({
      path: testInfo.outputPath(`standard-fields-${scheme.toLowerCase()}.png`)
    });
    await page.locator('html').evaluate((element) => {
      element.style.setProperty('--mar-ui-border-default', '#5c7097');
      element.style.setProperty('--mar-ui-border-subtle', '#4e5e73');
      element.style.setProperty('--mar-ui-border-medium', '#718293');
      element.style.setProperty('--mar-ui-text-secondary', '#93a5b6');
      element.style.setProperty('--mar-conversation-activity-fg', '#bf6ac9');
      element.style.setProperty('--mar-ui-control-focus', '#9c9c9c');
      element.style.setProperty('--mar-ui-overlay-border', '#7689a1');
      element.style.setProperty('--mar-ui-overlay-surface', '#37485e80');
    });
    await check();
    for (const [trigger, selector] of [
      ['Cascader field', '.mar-ui-cascader__popup'],
      ['Single date field', '.mar-ui-date-picker__popup'],
      ['Single time field', '.mar-ui-time-picker__popup']
    ] as const) {
      const input = fields.getByPlaceholder(trigger, { exact: true });
      await input.click();
      const popup = page.locator(`${selector}:visible`);
      await expect(popup).toHaveCSS('border-top-color', 'rgb(118, 137, 161)');
      expect(
        resolvedColorToHex(
          await popup.evaluate((element) => getComputedStyle(element).backgroundColor)
        )
      ).toBe('#37485e80');
      await expect(popup).toHaveCSS('box-shadow', /0px 4px 12px/u);
      await page.keyboard.press('Escape');
      await expect(popup).toBeHidden();
    }
  });
}
for (const [scheme, width, background] of [
  ['Dark', 1280, 'rgb(0, 117, 209)'],
  ['Light', 390, 'rgb(0, 87, 219)']
] as const) {
  test(`Selected calendar dates use the readable Primary text pair in ${scheme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    if (scheme === 'Light') {
      await applyTheme(page, 'Light');
    }
    const input = page.getByPlaceholder('Single date field', { exact: true });
    await input.click();
    const calendar = page.getByRole('dialog', { name: 'Calendar', exact: true });
    const day = calendar.locator('[data-day][data-outside="false"]').first();
    await day.click();
    const selection = calendar.getByRole('button', { pressed: true });
    await expect(selection).toHaveAttribute('aria-label', await input.inputValue());
    const number = selection.locator('.mar-ui-calendar-month__day-number');
    await expect(number).toHaveCSS('background-color', background);
    await expect(number).toHaveCSS('color', 'rgb(255, 255, 255)');
    expect(colorContrast('rgb(255, 255, 255)', background)).toBeGreaterThanOrEqual(4.5);
    await calendar.screenshot({
      path: testInfo.outputPath(`calendar-${scheme.toLowerCase()}.png`)
    });
  });
}
test('solid and inset field frames retain invalid and keyboard focus cues', async ({ page }) => {
  const date = page.getByPlaceholder('Invalid start date', { exact: true });
  const frame = page.locator('.mar-ui-date-picker__field').filter({ has: date });
  const invalidInput = page.getByRole('textbox', { name: 'Invalid text field' });
  const invalidSelect = page.getByRole('combobox', { name: 'Invalid field' });
  const addOn = page.getByRole('button', { name: 'Field add-on', exact: true });
  const calendar = frame.getByRole('button');
  const fields = [
    [invalidInput, page.locator('.mar-ui-input').filter({ has: invalidInput })],
    [invalidSelect, page.locator('.mar-ui-select__field').filter({ has: invalidSelect })],
    [date, frame]
  ] as const;
  await expect(date).toHaveAttribute('aria-invalid', 'true');
  await expect(frame).toHaveCSS('border-top-color', 'rgb(255, 98, 107)');
  await date.click();
  await expect(frame).toHaveAttribute('data-expanded', 'true');
  await expect(frame).toHaveCSS('border-top-color', 'rgb(255, 98, 107)');
  await date.press('Escape');
  await expect(frame).toHaveAttribute('data-expanded', 'false');
  for (const [input, fieldFrame] of fields) {
    // Focusing another control closes the picker; DOM blur alone has no related target.
    await addOn.focus();
    await expect(fieldFrame).toHaveCSS('outline-style', 'none');
    const readEdge = () =>
      fieldFrame.evaluate((element) => {
        const style = getComputedStyle(element);
        return [style.borderTopColor, style.boxShadow];
      });
    const errorEdge = await readEdge();
    if (input === invalidInput) await page.keyboard.press('Tab');
    else if (input === date) {
      await calendar.focus();
      await page.keyboard.press('Tab');
    } else await input.focus();
    await expect(input).toBeFocused();
    await expect(fieldFrame).toHaveCSS('outline-style', 'solid');
    await expect(fieldFrame).toHaveCSS('outline-width', '2px');
    await expect.poll(readEdge).toEqual(errorEdge);
  }
  await addOn.focus();
  await expect(frame).toHaveAttribute('data-expanded', 'false');
  await calendar.focus();
  await expect(calendar).toHaveCSS('outline-width', '2px');
  await expect(frame).toHaveCSS('outline-style', 'none');
});
for (const scheme of ['Light', 'Dark']) {
  test(
    'real controls preserve the built-in ' + scheme + ' palette and respond to custom states',
    async ({ page }, testInfo) => {
      const controls = page.getByRole('region', { name: 'Real theme controls' });
      await applyTheme(page, scheme);
      const typography = page.getByRole('region', { name: 'Real conversation typography' });
      const conversationText = scheme === 'Dark' ? 'rgb(234, 234, 234)' : 'rgb(23, 36, 58)';
      const conversationSecondary = scheme === 'Dark' ? 'rgb(194, 194, 194)' : 'rgb(67, 83, 107)';
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const selector of ['p', 'strong', 'h3', 'th', 'td', 'code'])
          await expect(typography.locator('.agent-markdown ' + selector).first()).toHaveCSS(
            'color',
            conversationText
          );
        await expect(typography.locator('.agent-markdown')).toHaveCSS('font-size', '14px');
        await expect(typography.locator('.conversation-metadata')).toHaveCSS(
          'color',
          conversationSecondary
        );
        await typography.screenshot({
          path: testInfo.outputPath('conversation-typography-' + width + '.png')
        });
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      // Resizing and screenshots can leave the pointer over a control; inspect its neutral state.
      await page.mouse.move(-10, -10);
      const panel = scheme === 'Dark' ? 'rgb(30, 30, 30)' : 'rgb(255, 255, 255)';
      await expect(controls.locator('.mar-ui-input')).toHaveCSS('background-color', panel);
      const select = controls.locator('.mar-ui-select__field');
      await expect(select).toHaveCSS('background-color', panel);
      const selectLabel = controls.locator('.mar-ui-select__label');
      const selectCaret = controls.locator('[data-mar-icon="chevron-down"]');
      await expect(selectLabel).toHaveCSS('color', conversationSecondary);
      await expect(selectCaret).toHaveCSS('color', conversationSecondary);
      await select.click();
      await page.getByRole('option', { name: 'One', exact: true }).click();
      await expect(selectLabel).toHaveText('One');
      await expect(selectLabel).toHaveCSS('color', conversationText);
      await expect(selectCaret).toHaveCSS('color', conversationSecondary);
      await expect(controls.locator('.mar-ui-table')).toHaveCSS('background-color', panel);
      await expect(controls.getByRole('button', { name: 'Sample default', exact: true })).toHaveCSS(
        'background-color',
        scheme === 'Dark' ? 'rgb(34, 34, 34)' : 'rgb(248, 251, 255)'
      );
      const primaryForeground = 'rgb(255, 255, 255)';
      await expect(controls.getByRole('button', { name: 'Sample primary', exact: true })).toHaveCSS(
        'color',
        primaryForeground
      );
      await expect(controls.getByRole('button', { name: 'Sample primary', exact: true })).toHaveCSS(
        'background-color',
        scheme === 'Dark' ? 'rgb(0, 117, 209)' : 'rgb(0, 87, 219)'
      );
      const primary = controls.getByRole('button', { name: 'Sample primary', exact: true });
      await primary.scrollIntoViewIfNeeded();
      const primaryBounds = await primary.boundingBox();
      await primary.screenshot({ path: testInfo.outputPath('primary-default.png') });
      await primary.hover();
      const hoverColor = scheme === 'Dark' ? 'rgb(0, 111, 197)' : 'rgb(0, 76, 195)';
      await expect(primary).toHaveCSS('background-color', hoverColor);
      await expect(primary).toHaveCSS(
        'border-top-color',
        scheme === 'Dark' ? 'rgb(42, 136, 205)' : 'rgba(0, 0, 0, 0)'
      );
      await expect(primary).toHaveCSS('color', primaryForeground);
      await expect(primary).toHaveCSS('transform', 'none');
      expect(await primary.boundingBox()).toEqual(primaryBounds);
      await primary.screenshot({ path: testInfo.outputPath('primary-hover.png') });
      await page.mouse.down();
      try {
        await expect(primary).toHaveCSS(
          'background-color',
          scheme === 'Dark' ? 'rgb(0, 102, 183)' : 'rgb(0, 66, 170)'
        );
        await expect(primary).toHaveCSS('color', primaryForeground);
      } finally {
        await page.mouse.up();
      }
      expect(
        resolvedColorToHex(
          await controls
            .getByRole('button', { name: 'Sample disabled primary', exact: true })
            .evaluate((element) => getComputedStyle(element).color)
        )
      ).toBe(scheme === 'Dark' ? '#777777' : '#707070');
      await expect(controls.getByRole('columnheader')).toHaveCSS(
        'background-color',
        scheme === 'Dark' ? 'rgb(34, 34, 34)' : 'rgb(241, 246, 252)'
      );
      await controls.locator('tbody tr').first().hover();
      await expect(controls.getByRole('cell').first()).toHaveCSS(
        'background-color',
        scheme === 'Dark' ? 'rgb(46, 46, 46)' : 'rgb(232, 241, 255)'
      );
      const link = controls.getByRole('button', { name: 'Sample link', exact: true });
      const linkColor = scheme === 'Dark' ? 'rgb(234, 234, 234)' : 'rgb(23, 78, 158)';
      await expect(link).toHaveCSS('color', linkColor);
      await expect(link).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await link.hover();
      await expect(link).toHaveCSS(
        'color',
        scheme === 'Dark' ? 'rgb(176, 176, 176)' : 'rgb(12, 39, 79)'
      );
      await expect(link).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      const anchor = controls.getByRole('link', { name: 'Sample anchor', exact: true });
      await expect(anchor).toHaveCSS(
        'color',
        scheme === 'Dark' ? 'rgb(117, 183, 255)' : 'rgb(23, 78, 158)'
      );
      await anchor.hover();
      await expect(anchor).toHaveCSS(
        'color',
        scheme === 'Dark' ? 'rgb(162, 206, 255)' : 'rgb(18, 58, 120)'
      );
      const neutral = controls.getByRole('button', { name: 'Sample neutral action', exact: true });
      const disabledNeutral = controls.getByRole('button', {
        name: 'Sample disabled neutral action',
        exact: true
      });
      const danger = controls.getByRole('button', { name: 'Sample dangerous action', exact: true });
      await page.mouse.move(0, 0);
      const neutralColor = await neutral.evaluate((element) => getComputedStyle(element).color);
      const dangerColor = await danger.evaluate((element) => getComputedStyle(element).color);
      const disabledNeutralColor = await disabledNeutral.evaluate(
        (element) => getComputedStyle(element).color
      );
      expect(neutralColor).not.toBe(dangerColor);
      expect(neutralColor).not.toBe(linkColor);
      expect(neutralColor).not.toBe(scheme === 'Dark' ? 'rgb(77, 163, 255)' : 'rgb(0, 95, 214)');
      await expect(disabledNeutral).toBeDisabled();
      for (const action of [neutral, disabledNeutral, danger]) {
        await expect(action).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await action.hover({ force: true });
        await expect(action).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      }
      await disabledNeutral.hover({ force: true });
      await expect(disabledNeutral).toHaveCSS('color', disabledNeutralColor);
      await neutral.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(neutral).toBeFocused();
      await expect(neutral).not.toHaveCSS('outline-style', 'none');
      await controls.screenshot({ path: testInfo.outputPath('action-hierarchy.png') });
      const management = page.getByRole('region', { name: 'Real management actions' });
      const edit = management.getByRole('button', { name: 'Edit', exact: true });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.mouse.move(0, 0);
        await expect(edit).toHaveCSS('color', neutralColor);
        await expect(edit).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await edit.click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toBeVisible();
        await expect(dialog.locator('.mar-ui-button--primary')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
        await management.screenshot({
          path: testInfo.outputPath('management-actions-' + width + '.png')
        });
      }
      await page.setViewportSize({ width: 1440, height: 900 });

      await applyColors(page, {
        '--mar-bg-panel': '#123456',
        '--mar-table-header-bg': '#234567',
        '--mar-table-row-hover-bg': '#345678',
        '--mar-button-primary-fg': '#fedcba',
        '--mar-button-primary-hover': '#234567',
        '--mar-button-primary-border': '#234567',
        '--mar-text-primary': '#d5c4af',
        '--mar-text-disabled': '#969696',
        '--mar-fill-soft': '#434343',
        '--mar-control-link-text': '#abcdef',
        '--mar-control-link-hover': '#bcdefa',
        '--mar-link-text': '#b4d4ff',
        '--mar-link-hover': '#d2e8ff'
      });

      await expect(controls.locator('.mar-ui-input')).toHaveCSS(
        'background-color',
        'rgb(18, 52, 86)'
      );
      await expect(controls.locator('.mar-ui-select__field')).toHaveCSS(
        'background-color',
        'rgb(18, 52, 86)'
      );
      await expect(selectLabel).toHaveCSS('color', 'rgb(213, 196, 175)');
      await expect(selectCaret).toHaveCSS('color', conversationSecondary);
      await expect(controls.locator('.mar-ui-table')).toHaveCSS(
        'background-color',
        'rgb(18, 52, 86)'
      );
      await expect(controls.getByRole('columnheader')).toHaveCSS(
        'background-color',
        'rgb(35, 69, 103)'
      );
      for (const selector of ['p', 'strong', 'h3', 'th', 'td', 'code'])
        await expect(typography.locator('.agent-markdown ' + selector).first()).toHaveCSS(
          'color',
          'rgb(213, 196, 175)'
        );
      await expect(typography.locator('.conversation-metadata')).toHaveCSS(
        'color',
        conversationSecondary
      );
      await expect(controls.getByRole('button', { name: 'Sample primary', exact: true })).toHaveCSS(
        'color',
        'rgb(254, 220, 186)'
      );
      await primary.hover();
      await expect(primary).toHaveCSS('background-color', 'rgb(35, 69, 103)');
      await expect(primary).toHaveCSS('border-top-color', 'rgb(35, 69, 103)');
      const disabledPrimary = controls.getByRole('button', {
        name: 'Sample disabled primary',
        exact: true
      });
      const disabledColor = async () =>
        resolvedColorToHex(
          await disabledPrimary.evaluate((element) => getComputedStyle(element).color)
        );
      const disabledForeground = '#969696';
      await expect.poll(disabledColor).toBe(disabledForeground);
      await expect(disabledPrimary).toHaveCSS('background-color', 'rgb(67, 67, 67)');
      await disabledPrimary.hover();
      await expect.poll(disabledColor).toBe(disabledForeground);
      await expect(disabledPrimary).toHaveCSS('background-color', 'rgb(67, 67, 67)');
      await expect(controls.getByRole('button', { name: 'Sample link', exact: true })).toHaveCSS(
        'color',
        'rgb(171, 205, 239)'
      );
      await expect(
        controls.getByRole('button', { name: 'Sample disabled link', exact: true })
      ).toHaveCSS('color', 'rgb(150, 150, 150)');
      await controls.getByRole('button', { name: 'Sample link', exact: true }).hover();
      await expect(controls.getByRole('button', { name: 'Sample link', exact: true })).toHaveCSS(
        'color',
        'rgb(188, 222, 250)'
      );
      await expect(anchor).toHaveCSS('color', 'rgb(180, 212, 255)');
      await anchor.hover();
      await expect(anchor).toHaveCSS('color', 'rgb(210, 232, 255)');
      await controls.locator('tbody tr').first().hover();
      await expect(controls.getByRole('cell').first()).toHaveCSS(
        'background-color',
        'rgb(52, 86, 120)'
      );
    }
  );
}
for (const scheme of ['Light', 'Dark']) {
  test(
    'responsive layout tokens remain independent of the ' + scheme + ' color mapping',
    async ({ page }) => {
      await applyTheme(page, scheme);
      const aliases = componentAliases;
      // Include both breakpoint edges and resize back to mobile to catch stale overrides.
      for (const width of [390, 767, 768, 860, 861, 1440, 420]) {
        await page.setViewportSize({ width, height: 900 });
        const mobile = width < 768;
        const expected = {
          '--mar-sidebar-header-height': mobile ? '46px' : '44px',
          '--mar-brand-logo-size': mobile ? '26px' : '35px',
          '--mar-font-size-body': mobile ? '0.875rem' : '14px',
          '--mar-font-size-control': mobile ? '0.8125rem' : '12px',
          '--mar-compact-control-size': mobile ? '32px' : '26px',
          '--mar-utility-control-size': mobile ? '28px' : '24px',
          '--mar-session-row-min-height': mobile ? '34px' : '32px',
          '--mar-workbench-sidebar-width': mobile ? '222px' : width <= 860 ? '220px' : '244px'
        };
        const actual = await page.locator('html').evaluate((element, names) => {
          const style = getComputedStyle(element);
          return Object.fromEntries(
            names.map((name) => [name, style.getPropertyValue(name).trim()])
          );
        }, Object.keys(expected));
        expect(actual, scheme + ' at ' + width).toEqual(expected);
        const resolvedAliases = await page.locator('html').evaluate((element, mapping) => {
          const style = getComputedStyle(element);
          return Object.entries(mapping).map(([alias, token]) => ({
            alias,
            actual: style.getPropertyValue(alias).trim(),
            expected: style.getPropertyValue(token).trim()
          }));
        }, aliases);
        for (const alias of resolvedAliases)
          expect(alias.actual, alias.alias + ' at ' + width).toBe(alias.expected);
      }
    }
  );
}
test('real message feedback follows light, dark, and custom theme tokens and keeps duplicates separate', async ({
  page
}) => {
  for (const scheme of ['Light', 'Dark']) {
    await applyTheme(page, scheme);
    await page.getByTestId('show-info-feedback').click();
    const message = page
      .locator('.mar-message--info')
      .filter({ hasText: 'Theme-aware info feedback' });
    await expect(message).toContainText('Theme-aware info feedback');
    await expectMessageThemeTokens(message, '--mar-text-secondary');
    await expectMessageIconAlignment(message);
    await message.locator('.mar-message-close').click();
    await expect(message).toHaveCount(0);
  }

  await applyColors(page, {
    '--mar-control-bg-color-overlay': '#263547',
    '--mar-text-primary': '#f4f6fa',
    '--mar-text-secondary': '#c3d0df',
    '--mar-border-default': '#718096',
    '--mar-conversation-activity-fg': '#72a9ff',
    '--mar-control-color-success': '#39a879',
    '--mar-control-color-warning': '#e2a83b',
    '--mar-control-color-danger': '#f06a65'
  });

  for (const [testId, type, token] of [
    ['show-info-feedback', 'info', '--mar-text-secondary'],
    ['show-success-feedback', 'success', '--mar-control-color-success'],
    ['show-warning-feedback', 'warning', '--mar-control-color-warning'],
    ['show-error-feedback', 'error', '--mar-control-color-danger']
  ] as const) {
    await page.getByTestId(testId).click();
    const message = page
      .locator('.mar-message--' + type)
      .filter({ hasText: 'Theme-aware ' + type + ' feedback' });
    await expect(message).toBeVisible();
    await expectMessageThemeTokens(message, token);
    await expectMessageIconAlignment(message);
    await message.locator('.mar-message-close').click();
    await expect(message).toHaveCount(0);
  }

  await page.getByTestId('show-repeated-feedback').click();
  const repeated = page
    .locator('.mar-message--info')
    .filter({ hasText: 'Repeated feedback event' });
  await expect(repeated).toHaveCount(2);
  await expect
    .poll(async () => {
      const tops = await repeated.evaluateAll((elements) =>
        elements.map((element) => element.getBoundingClientRect().top)
      );
      return tops.length === 2 && Math.abs(tops[0]! - tops[1]!) > 1;
    })
    .toBe(true);
  await repeated.first().locator('.mar-message-close').click();
  await repeated.last().locator('.mar-message-close').click();
  await expect(repeated).toHaveCount(0);
});
test('short and diagnostic feedback automatically disappear while hover pauses dismissal', async ({
  page
}) => {
  await page.clock.install();
  await page.mouse.move(0, 0);
  await page.getByTestId('show-info-feedback').click();
  const info = page.locator('.mar-message--info');
  await expect(info).toBeVisible();
  await page.clock.runFor(2_000);
  await expect(info).toBeVisible();
  await page.clock.runFor(1_500);
  await expect(info).toHaveCount(0);

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.getByTestId('show-long-feedback').click();
    const error = page.locator('.mar-message--error');
    await expect(error).toBeVisible();
    await page.clock.runFor(5_000);
    await expect(error).toBeVisible();
    await error.hover();
    await page.clock.runFor(7_000);
    await expect(error).toBeVisible();
    await page.mouse.move(0, 0);
    await page.clock.runFor(6_500);
    await expect(error).toHaveCount(0);
  }
});
test('mobile long feedback scrolls without trapping its accessible close control and dialogs close with Escape', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId('show-plain-text-feedback').click();
  const plainTextMessage = page
    .locator('.mar-message--warning')
    .filter({ hasText: 'Plain text <img data-feedback-payload=unsafe src=x>' });
  await expect(plainTextMessage.locator('.mar-message-text')).toHaveText(
    'Plain text <img data-feedback-payload=unsafe src=x>'
  );
  await expect(plainTextMessage.locator('img')).toHaveCount(0);
  await plainTextMessage.locator('.mar-message-close').click();
  await expect(plainTextMessage).toHaveCount(0);

  await page.getByTestId('open-feedback-dialog').click();
  const dialog = page.getByRole('dialog', { name: 'Message feedback dialog', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  await page.getByTestId('show-dialog-feedback').click();
  const message = dialog
    .locator('.mar-message--error')
    .filter({ hasText: 'Line 1: long feedback remains readable and can be dismissed.' });
  const content = message.locator('.mar-message-text');
  const close = message.locator('.mar-message-close');
  await expect(content).toContainText(
    'Line 1: long feedback remains readable and can be dismissed.'
  );
  await expectMessageIconAlignment(message);
  expect(await message.evaluate((element) => element.closest('[role="dialog"]') !== null)).toBe(
    true
  );
  await expect(dialog).toBeVisible();

  const layout = await message.evaluate((element) => {
    const content = element.querySelector('.mar-message-text')!;
    const close = element.querySelector('.mar-ui-message__close')!;
    const rect = (target: Element) => {
      const { x, y, width, height } = target.getBoundingClientRect();
      return { x, y, width, height, right: x + width, bottom: y + height };
    };
    return {
      message: rect(element),
      content: rect(content),
      close: rect(close),
      scrollHeight: content.scrollHeight,
      clientHeight: content.clientHeight,
      scrollWidth: content.scrollWidth,
      clientWidth: content.clientWidth,
      closeOutsideContent: !content.contains(close)
    };
  });
  expect(layout.message.x).toBeGreaterThanOrEqual(16);
  expect(layout.message.right).toBeLessThanOrEqual(374);
  expect(layout.content.right).toBeLessThanOrEqual(layout.close.x);
  expect(Math.min(layout.close.width, layout.close.height)).toBeGreaterThanOrEqual(24);
  expect(layout.closeOutsideContent).toBe(true);
  expect(layout.scrollHeight).toBeGreaterThan(layout.clientHeight);
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth);

  await expect(close).toHaveRole('button');
  await expect(close).toHaveAccessibleName(/close/i);
  await content.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect.poll(() => content.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect(close).toBeVisible();
  await close.focus();
  await expect(close).toBeFocused();
  await close.press('Enter');
  await expect(message).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});
test('dialog-attached feedback leaves no offset after the dialog closes', async ({ page }) => {
  await page.getByTestId('show-info-feedback').click();
  const baselineMessage = page
    .locator('.mar-message--info')
    .filter({ hasText: 'Theme-aware info feedback' });
  await expect(baselineMessage).toBeVisible();
  await expect(baselineMessage).toHaveCSS('opacity', '1');
  const baselineTop = await baselineMessage.evaluate(
    (element) => element.getBoundingClientRect().top
  );
  expect(Number.isFinite(baselineTop)).toBe(true);
  await baselineMessage.locator('.mar-message-close').click();
  await expect(baselineMessage).toHaveCount(0);

  await page.getByTestId('open-feedback-dialog').click();
  const dialog = page.getByRole('dialog', { name: 'Message feedback dialog', exact: true });
  await expect(dialog).toBeVisible();
  await page.getByTestId('show-dialog-feedback').click();
  const dialogMessage = dialog
    .locator('.mar-message--error')
    .filter({ hasText: 'Line 1: long feedback remains readable and can be dismissed.' });
  await expect(dialogMessage).toBeVisible();

  await dialog.locator('.mar-ui-dialog__close').click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page
      .locator('.mar-message--error')
      .filter({ hasText: 'Line 1: long feedback remains readable and can be dismissed.' })
  ).toHaveCount(0);

  await page.getByTestId('show-info-feedback').click();
  const nextMessage = page
    .locator('.mar-message--info')
    .filter({ hasText: 'Theme-aware info feedback' });
  await expect(nextMessage).toBeVisible();
  await expect(nextMessage).toHaveCSS('opacity', '1');
  const nextTop = await nextMessage.evaluate((element) => element.getBoundingClientRect().top);
  expect(nextTop).toBeCloseTo(baselineTop, 1);

  await nextMessage.locator('.mar-message-close').click();
  await expect(nextMessage).toHaveCount(0);
});
test('successful dialog saves keep their feedback after the dialog is destroyed', async ({
  page
}) => {
  await page.getByTestId('open-feedback-dialog').click();
  await page.getByTestId('save-feedback-dialog').click();
  await expect(
    page.getByRole('dialog', { name: 'Message feedback dialog', exact: true })
  ).toHaveCount(0);
  const message = page
    .locator('.mar-message--success')
    .filter({ hasText: 'Dialog settings saved' });
  await expect(message).toBeVisible();
  await expect(message).toHaveJSProperty('isConnected', true);
  await message.locator('.mar-message-close').click();
  await expect(message).toHaveCount(0);
});
