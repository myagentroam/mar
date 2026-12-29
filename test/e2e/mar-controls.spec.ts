import { expect, test } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/mar-ui/components/button/MarButton.vue
// @test-covers packages/mar-ui/components/cascader/MarCascader.vue
// @test-covers packages/mar-ui/components/checkbox/MarCheckbox.vue
// @test-covers packages/mar-ui/components/date-picker/MarDatePicker.vue
// @test-covers packages/mar-ui/components/form/field-frame.css
// @test-covers packages/mar-ui/components/input-number/MarInputNumber.vue
// @test-covers packages/mar-ui/components/radio/MarRadio.vue
// @test-covers packages/mar-ui/components/radio/MarRadioGroup.vue
// @test-covers packages/mar-ui/components/segmented/MarSegmented.vue
// @test-covers packages/mar-ui/components/time-picker/MarTimePicker.vue
// @test-covers packages/mar-ui/components/time-select/MarTimeSelect.vue
let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/mar-controls.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

test('Forced colors retain checkbox and joined radio selection cues', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await page.goto(`${fixture.url}mar-controls.html`);
  const box = page.getByRole('checkbox', { name: 'Select row' });
  await box.focus();
  await box.press('Space');
  await expect(box).toBeChecked();
  await expect(box).toHaveCSS('appearance', 'auto');
  const metric = page.getByRole('radiogroup', { name: 'Metric' });
  await metric.locator('label').last().click();
  await expect(metric.locator('input:checked + label')).toHaveCSS(
    'text-decoration-line',
    'underline'
  );
  await expect(metric.locator('input:not(:checked) + label')).toHaveCSS(
    'text-decoration-line',
    'none'
  );
});

test('Forced colors distinguish period and tab after focus leaves', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.goto(`${fixture.url}mar-controls.html`);
  const period = page.getByRole('radiogroup', { name: 'Period' });
  const tabs = page.getByRole('tablist').first().getByRole('tab');
  for (const i of [0, 1]) {
    const radio = period.getByRole('radio').nth(i);
    await radio.press('Space');
    await tabs.nth(i).click();
    await page.getByRole('checkbox', { name: 'Select row' }).focus();
    await page.mouse.move(0, 0);
    await expect(radio).toBeChecked();
    await expect(tabs.nth(i)).toHaveAttribute('aria-selected', 'true');
    await expect(period.locator('label').nth(i)).toHaveCSS('text-decoration-line', 'underline');
    await expect(period.locator('label').nth(1 - i)).toHaveCSS('text-decoration-line', 'none');
    await expect(tabs.nth(i)).toHaveCSS('border-top-style', 'solid');
    await expect(tabs.nth(1 - i)).toHaveCSS('border-top-style', 'none');
  }
});

test('Forced colors distinguish the draft hour after focus leaves', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await page.goto(`${fixture.url}mar-controls.html`);
  await page.getByRole('textbox', { name: 'Time', exact: true }).click();
  const hours = page.locator('.mar-ui-time-picker__column').first();
  for (const value of ['01', '02']) {
    const choice = hours.getByRole('button', { name: value, exact: true });
    await choice.click();
    await page
      .getByRole('dialog', { name: 'Time' })
      .getByRole('button', { name: 'Cancel' })
      .focus();
    await page.mouse.move(0, 0);
    await expect(choice).toHaveAttribute('aria-pressed', 'true');
    await expect(choice).toHaveCSS('text-decoration-line', 'underline');
    await expect(
      hours.getByRole('button', { name: value === '01' ? '02' : '01', exact: true })
    ).toHaveCSS('text-decoration-line', 'none');
  }
});
test('Touch controls return to their resting appearance after a tap', async ({ browser }) => {
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 390, height: 844 } });
  try {
    await page.goto(`${fixture.url}mar-controls.html?theme=dark`);
    const clearTime = page.locator('.mar-ui-time-picker').getByRole('button', { name: 'Clear' });
    await expect(clearTime).toHaveCSS('opacity', '1');
    await clearTime.tap({ position: { x: 2, y: 2 } });
    await expect(page.getByLabel('Time value')).toHaveText('null');
    const checkbox = page.getByRole('checkbox', { name: 'Select row' });
    const border = await checkbox.evaluate((node) => getComputedStyle(node).borderTopColor);
    // Simulate the compatibility mouse event some touch browsers retain after a tap.
    await checkbox.hover();
    await expect(checkbox).toHaveCSS('border-top-color', border);
    const target = page.locator('.mar-ui-checkbox').filter({ has: checkbox });
    expect((await target.boundingBox())!.width).toBeGreaterThanOrEqual(24);
    await target.tap({ position: { x: 2, y: 2 } });
    await expect(checkbox).toBeChecked();
    await checkbox.tap();
    await expect(checkbox).not.toBeChecked();
    await expect(checkbox).toHaveCSS('border-top-color', border);
  } finally {
    await page.close();
  }
});

test('Button-shaped links match native button geometry without a global box-sizing reset', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 720 });
  await page.goto(`${fixture.url}mar-controls.html?theme=dark&button-row=1`);
  // Restore the browser defaults only for the action roots to exercise MAR UI in isolation.
  await page.addStyleTag({
    content: `:where([aria-label="Standard actions"] .mar-ui-button) { box-sizing: revert; }`
  });
  const row = page.getByRole('region', { name: 'Standard actions' });
  const button = row.getByRole('button', { name: 'Create', exact: true });
  const link = row.getByRole('link', { name: 'Open', exact: true });
  await expect(link).toBeVisible();
  const action = (await button.boundingBox())!;
  const navigation = (await link.boundingBox())!;
  expect(navigation.height).toBeCloseTo(action.height, 0);
  expect(navigation.y).toBeCloseTo(action.y, 0);
  await link.press('Enter');
  await expect(page).toHaveURL(/#action-destination$/u);
});

test('Standard actions with and without icons align outside a dialog, including while busy', async ({
  page
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const [width, theme] of [
    [1280, 'light'],
    [390, 'dark']
  ] as const) {
    await page.setViewportSize({ width, height: 720 });
    await page.goto(`${fixture.url}mar-controls.html?theme=${theme}&button-row=1`);
    const row = page.getByRole('region', { name: 'Standard actions' });
    const cancel = row.getByRole('button', { name: 'Cancel' });
    const create = row.getByRole('button', { name: 'Create' });
    const open = row.getByRole('link', { name: 'Open', exact: true });
    const refresh = row.getByRole('button', { name: 'Refresh' });
    const iconLink = row.getByRole('link', { name: 'Open destination' });
    await expect(create).toBeVisible();
    // Exercise both the default density and larger root-relative button padding.
    for (const rootFontSize of ['', '20px']) {
      await page.evaluate((size) => (document.documentElement.style.fontSize = size), rootFontSize);
      const initial = (await cancel.boundingBox())!;
      const labelSize = await create.evaluate((button) =>
        parseFloat(getComputedStyle(button).fontSize)
      );
      expect((await open.locator('[data-mar-icon]').boundingBox())!.height).toBeCloseTo(
        labelSize,
        1
      );
      for (const busy of [false, true]) {
        if (busy) {
          await row.getByRole('button', { name: 'Toggle busy' }).click();
          await expect(create).toHaveAttribute('aria-busy', 'true');
          await expect(iconLink).not.toHaveAttribute('href');
        }
        for (const action of [refresh, iconLink]) {
          await expect(action.locator('[data-mar-icon]')).toHaveCSS(
            'height',
            `${width < 768 ? 18 : labelSize}px`
          );
        }
        const iconButton = (await create.boundingBox())!;
        const textButton = (await cancel.boundingBox())!;
        const icon = (await create.locator('[data-mar-icon]').boundingBox())!;
        expect(icon.height, `${width}px viewport, busy: ${busy}`).toBeCloseTo(labelSize, 1);
        expect(icon.width).toBeCloseTo(labelSize, 1);
        if (busy) {
          const spinner = (await cancel.locator('[data-mar-icon="loading-action"]').boundingBox())!;
          expect(spinner.height).toBeCloseTo(labelSize, 1);
          expect(spinner.y + spinner.height / 2).toBeCloseTo(
            textButton.y + textButton.height / 2,
            0
          );
        }
        expect(iconButton.height).toBeCloseTo(initial.height, 0);
        expect(iconButton.height).toBeCloseTo(textButton.height, 0);
        expect(iconButton.y).toBeCloseTo(textButton.y, 0);
        expect(textButton.height).toBeCloseTo(initial.height, 0);
        expect(icon.y + icon.height / 2).toBeCloseTo(iconButton.y + iconButton.height / 2, 0);
      }
      await row.getByRole('button', { name: 'Toggle busy' }).click();
      await expect(create).not.toHaveAttribute('aria-busy');
    }
    await row.screenshot({ path: testInfo.outputPath(`standard-actions-${width}.png`) });
  }
});

for (const [theme, width] of [
  ['light', 1280],
  ['dark', 390]
] as const) {
  test(`Alert aligns both icons with the first line of wrapped feedback at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 930 });
    await page.goto(`${fixture.url}mar-controls.html?theme=${theme}`);
    const alert = page.getByRole('alert');
    await alert.evaluate((el) => {
      el.style.width = '220px';
    });
    const title = alert.locator('.mar-ui-alert__title');
    const description = alert.locator('.mar-ui-alert__description');
    const line = parseFloat(await title.evaluate((el) => getComputedStyle(el).lineHeight));
    const text = (await description.boundingBox())!;
    expect(text.height).toBeGreaterThan(line);
    const box = (await alert.boundingBox())!;
    const heading = (await title.boundingBox())!;
    const icon = (await alert.locator('.mar-ui-alert__icon').boundingBox())!;
    const dismiss = (await alert.getByRole('button').boundingBox())!;
    expect(text.x).toBe(heading.x);
    expect(icon.x + icon.width / 2 - box.x).toBeCloseTo(
      box.x + box.width - dismiss.x - dismiss.width / 2,
      1
    );
    for (const item of [icon, dismiss])
      expect(item.y + item.height / 2).toBeCloseTo(heading.y + line / 2, 1);
    expect(text.y - heading.y - heading.height).toBe(2);
  });

  test(`Range trigger keeps its alignment while typing at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 930 });
    await page.goto(`${fixture.url}mar-controls.html?theme=${theme}`);
    const field = page.locator('.mar-ui-date-picker__field[data-range=true]');
    const start = field.locator('input').first();
    await start.focus();
    const center = () =>
      field.locator('.mar-ui-date-picker__separator').evaluate((el) => {
        const r = el.getBoundingClientRect();
        return r.x + r.width / 2;
      });
    const before = await center();
    await start.fill('2');
    await expect(field.getByRole('button', { name: 'Clear' })).toBeVisible();
    expect(await center()).toBeCloseTo(before, 1);
    const calendar = (await field.getByRole('button', { name: 'Calendar' }).boundingBox())!;
    if (await field.evaluate((el) => getComputedStyle(el).display === 'grid'))
      expect(before).toBeCloseTo(calendar.x + calendar.width / 2, 1);
  });

  test(`Field actions and alert dismissal keep usable targets at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 930 });
    await page.goto(`${fixture.url}mar-controls.html?theme=${theme}`);
    const time = page.locator('.mar-ui-time-picker');
    await time.evaluate((el) => {
      el.parentElement!.style.cssText = 'display:grid;grid-template-columns:144px';
      el.style.width = '100%';
    });
    expect((await time.boundingBox())!.width).toBeLessThanOrEqual(144);
    const actions = page.locator(
      '.mar-ui-time-picker__field > button, .mar-ui-date-picker__field > button, .mar-ui-input-number > button, .mar-ui-cascader__field > span'
    );
    await expect(actions).toHaveCount(7);
    const size = width < 768 ? 30 : 24;
    for (const action of await actions.all()) {
      const box = (await action.boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(size);
    }
    const clearTime = time.getByRole('button', { name: 'Clear' });
    await page.mouse.move(0, 0);
    await expect(clearTime).toHaveCSS('opacity', '0');
    await time.locator('input').focus();
    await expect(clearTime).toHaveCSS('opacity', '1');
    const step = (await page.locator('.mar-ui-input-number > button').first().boundingBox())!;
    expect(step.width).toBe(size);
    const alert = page.getByRole('alert');
    const close = alert.getByRole('button');
    const target = (await close.boundingBox())!;
    expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(24);
    const icon = (await alert.locator('.mar-ui-alert__icon').boundingBox())!;
    expect(Math.abs(target.y + target.height / 2 - icon.y - icon.height / 2)).toBeLessThan(1);
    await close.click();
    await expect(alert).toBeHidden();
    await time.hover();
    await expect(clearTime).toHaveCSS('opacity', '1');
    await clearTime.click({ position: { x: 2, y: 2 } });
    await expect(page.getByLabel('Time value')).toHaveText('null');
  });

  test(`MAR Input uses compact typography by default at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 930 });
    await page.goto(`${fixture.url}mar-controls.html?theme=${theme}&inputs`);
    await page.evaluate(() => document.documentElement.classList.add('console-ui'));
    const input = page.getByRole('textbox', { name: 'Name', exact: true });
    const inputSize = width < 768 ? '13px' : '12px';
    await expect(input).toHaveCSS('font-size', inputSize);
    await expect(page.locator('.mar-ui-input').filter({ has: input })).toHaveCSS(
      'height',
      width < 768 ? '32px' : '26px'
    );
    expect(await input.evaluate((field) => getComputedStyle(field, '::placeholder').fontSize)).toBe(
      inputSize
    );
    const notes = page.getByRole('textbox', { name: 'Notes', exact: true });
    const notesSize = await notes.evaluate((field) => {
      const probe = document.createElement('span');
      probe.style.fontSize = 'var(--mar-font-size-input)';
      field.after(probe);
      const size = getComputedStyle(probe).fontSize;
      probe.remove();
      return size;
    });
    await expect(notes).toHaveCSS('font-size', notesSize);
    await expect(page.getByText('0 / 80')).toHaveCSS('font-size', width < 768 ? '11px' : '12px');
  });

  test(`MAR controls render and keep interactive state at ${width}px in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 930 });
    await page.goto(`${fixture.url}mar-controls.html?theme=${theme}`);
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Changes are saved as a draft.');
    const alertClose = alert.getByRole('button', { name: 'Close' });
    await page.keyboard.press('Tab');
    await alertClose.focus();
    const focusColor = theme === 'light' ? 'rgb(23, 78, 158)' : 'rgb(117, 183, 255)';
    await expect(alertClose).toHaveCSS('outline-color', focusColor);
    await expect(alertClose).toHaveCSS('outline-style', 'solid');
    await expect(alertClose).toHaveCSS('outline-width', '2px');
    await expect(page.getByText('SomePathWithoutSpaces/Segment/AnotherSegment')).toBeVisible();
    const details = page.locator('dl').filter({ hasText: 'Test fixture' });
    const first = details.locator('.mar-ui-descriptions__item').nth(0);
    const second = details.locator('.mar-ui-descriptions__item').nth(1);
    const third = details.locator('.mar-ui-descriptions__item').nth(2);
    const firstBox = (await first.boundingBox())!;
    const secondBox = (await second.boundingBox())!;
    await expect(first).toHaveCSS('border-block-start-width', '0px');
    await expect(third).toHaveCSS('border-block-start-width', '1px');
    const unruled = page.getByTestId('unruled-details').locator('.mar-ui-descriptions__item');
    await expect(unruled.last()).toHaveCSS('border-block-start-width', '0px');
    for (const item of [first, unruled.first()]) {
      await expect(item).toHaveCSS('padding-block-start', '4px');
      await expect(item).toHaveCSS('padding-block-end', '4px');
      await expect(item.locator('dd')).toHaveCSS('font-size', '14px');
    }
    if (width === 390) {
      expect(secondBox.x).toBeCloseTo(firstBox.x, 1);
      expect(secondBox.y).toBeGreaterThan(firstBox.y);
      await expect(second).toHaveCSS('border-block-start-width', '1px');
    } else {
      expect(secondBox.x).toBeGreaterThan(firstBox.x);
      expect(secondBox.y).toBeCloseTo(firstBox.y, 1);
      await expect(second).toHaveCSS('border-block-start-width', '0px');
    }
    const checkbox = page.getByRole('checkbox', { name: 'Read' });
    const rowCheckbox = page.getByRole('checkbox', { name: 'Select row' });
    await expect(rowCheckbox.locator('xpath=../..')).toHaveText('');
    await rowCheckbox.check();
    await expect(rowCheckbox).toBeChecked();
    const checkboxContrast = async () => {
      const colors = await checkbox.evaluate((input) => {
        const style = getComputedStyle(input);
        return [style.borderTopColor, style.backgroundColor];
      });
      const luminances = colors.map((color) => {
        const hex = resolvedColorToHex(color);
        return [0.2126, 0.7152, 0.0722].reduce((sum, weight, channel) => {
          const offset = 1 + channel * 2;
          const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
          return (
            sum + weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
          );
        }, 0);
      });
      return (Math.max(...luminances) + 0.05) / (Math.min(...luminances) + 0.05);
    };
    await expect(checkbox).not.toBeChecked();
    await expect(checkbox).toHaveCSS('border-top-width', '1px');
    const restingCheckboxContrast = await checkboxContrast();
    expect(restingCheckboxContrast).toBeGreaterThanOrEqual(3);
    await checkbox.hover();
    expect(await checkboxContrast()).toBeGreaterThan(restingCheckboxContrast);
    await checkbox.check();
    await expect(page.getByRole('checkbox', { name: 'Write' })).toBeDisabled();
    await expect(page.getByLabel('Permissions value')).toHaveText('read');
    const scope = page.getByRole('radiogroup', { name: 'Search scope' });
    const sessionLabel = scope.getByText('Current session');
    const session = scope.getByRole('radio', { name: 'Current session' });
    const workspace = scope.getByRole('radio', { name: 'Entire workspace' });
    await expect(session).toHaveCSS('appearance', 'none');
    await expect(session).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const selectedColor = await workspace.evaluate((el) => getComputedStyle(el).borderTopColor);
    await expect(workspace).toHaveCSS('background-color', selectedColor);
    await expect(workspace).toHaveCSS('background-clip', 'content-box');
    await expect(sessionLabel).toHaveCSS('font-weight', '400');
    await sessionLabel.click();
    await expect(session).toBeChecked();
    await expect(session).toHaveCSS('background-color', selectedColor);
    await expect(workspace).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await page.keyboard.press('Tab');
    await session.focus();
    await expect(session).toHaveCSS('outline-style', 'solid');
    await expect(session).toHaveCSS('outline-color', focusColor);
    await session.press('ArrowRight');
    await expect(workspace).toBeChecked();
    await expect(workspace).toBeFocused();
    await expect(workspace).toHaveCSS('outline-style', 'solid');
    await expect(workspace).toHaveCSS('outline-color', focusColor);
    await expect(workspace).toHaveCSS('background-color', selectedColor);
    await sessionLabel.click();
    await expect(session).toBeChecked();
    await expect(session).toHaveCSS('outline-style', 'none');
    await expect(sessionLabel).toHaveCSS('font-weight', '400');
    const requests = page.getByText('Requests', { exact: true });
    await expect(requests).toHaveCSS('font-size', width < 768 ? '13px' : '12px');
    await expect(requests).toHaveCSS('font-weight', '400');
    const restingBackground = await requests.evaluate((el) => getComputedStyle(el).backgroundColor);
    await requests.hover();
    await expect(requests).not.toHaveCSS('background-color', restingBackground);
    const hoverFill = await requests.evaluate((el) => getComputedStyle(el).backgroundColor);
    await page.getByRole('radio', { name: 'Requests' }).check();
    await expect(requests).not.toHaveCSS('background-color', hoverFill);
    await expect(page.getByLabel('Metric value')).toHaveText('b');
    await expect(requests).toHaveCSS('font-weight', '400');
    await expect(requests).not.toHaveCSS('background-color', restingBackground);
    const quantity = page.getByRole('spinbutton', { name: 'Quantity' });
    const expiration = page.getByRole('textbox', { name: 'Expires at' });
    await expect(quantity).toHaveCSS('font-size', width < 768 ? '13px' : '12px');
    await expect(expiration).toHaveCSS('font-size', width < 768 ? '13px' : '12px');
    // A bold field label must not set the weight of the editable value or placeholder.
    const emphasis = await page.addStyleTag({ content: 'section { font-weight: 600; }' });
    for (const field of [
      quantity,
      expiration,
      page.getByRole('textbox', { name: 'Time', exact: true }),
      page.getByRole('combobox', { name: 'Owner' })
    ]) {
      await expect(field).toHaveCSS('font-weight', '400');
      await expect(field).toHaveAttribute('placeholder', /\S/);
      expect(await field.evaluate((el) => getComputedStyle(el, '::placeholder').fontWeight)).toBe(
        '400'
      );
    }
    await emphasis.evaluate((el) => (el as HTMLStyleElement).remove());
    await quantity.press('ArrowUp');
    await expect(quantity).toHaveValue('3');
    await expect(page.getByRole('button', { name: /increase/i })).toBeDisabled();
    await page.getByRole('tab', { name: 'Overview' }).press('ArrowRight');
    const detailsTab = page.getByRole('tab', { name: 'Details' });
    await expect(detailsTab).toBeFocused();
    await expect(detailsTab).toHaveCSS('outline-color', focusColor);
    await expect(detailsTab).toHaveCSS('outline-style', 'solid');
    await expect(detailsTab).toHaveCSS('outline-width', '2px');
    await expect(page.getByRole('tabpanel')).toHaveText('Details panel');
    const period = page.getByRole('radiogroup', { name: 'Period' });
    const day = period.getByRole('radio', { name: 'Day' });
    const week = period.getByRole('radio', { name: 'Week' });
    await expect(period).toHaveCSS('height', width < 768 ? '32px' : '26px');
    await expect(period).toHaveCSS('font-size', width < 768 ? '13px' : '12px');
    await expect(day).toBeChecked();
    await expect(period.locator('.is-selected .mar-segmented-indicator')).toBeVisible();
    await day.press('ArrowRight');
    await expect(week).toBeFocused();
    await expect(week).toBeChecked();
    await day.click();
    await expect(day).toBeChecked();
    const options = period.locator('.mar-segmented-option');
    await day.press('ArrowRight');
    await expect(week).toBeFocused();
    await expect(options.last()).toHaveCSS('outline-style', 'solid');
    await expect(options.last()).toHaveCSS('outline-color', focusColor);
    // A selected fill can obscure the inset focus ring even when its CSS is correct.
    const focused = await options.last().screenshot({ animations: 'disabled', scale: 'css' });
    const ring = await page.evaluate(async (png) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const context = document.createElement('canvas').getContext('2d')!;
      context.drawImage(image, 0, 0);
      const [r, g, b] = context.getImageData(Math.floor(image.width / 2), 1, 1, 1).data;
      return `rgb(${r}, ${g}, ${b})`;
    }, focused.toString('base64'));
    expect(ring).toBe(focusColor);
    await day.click();
    await expect(options.first()).toHaveCSS('outline-style', 'none');
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
      .toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`${theme}-${width}.png`) });
  });
}

test('Narrow choices wrap text inside each target without breaking joined buttons', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto(`${fixture.url}mar-controls.html?long-choices`);
  const section = page.getByRole('region', { name: 'Interaction controls' });
  await section.evaluate((el) => {
    el.style.width = '200px';
  });
  const choices = section.locator(
    '.mar-ui-checkbox-group, .mar-ui-radio-group, .mar-segmented-option'
  );
  await expect(choices).toHaveCount(5);
  expect(
    await choices.evaluateAll((items) => items.map((el) => el.scrollWidth - el.clientWidth))
  ).toEqual([0, 0, 0, 0, 0]);
  for (const fontSize of ['', '32px']) {
    await page.evaluate((size) => {
      document.documentElement.style.fontSize = size;
    }, fontSize);
    for (const selector of ['.mar-ui-checkbox', '.mar-ui-radio:not(.mar-ui-radio--button)']) {
      const option = section
        .locator(selector)
        .filter({ has: page.locator('label') })
        .first();
      const offset = await option.evaluate((el) => {
        const mark = el.querySelector('input')!.getBoundingClientRect();
        const label = el.querySelector('label')!;
        const range = document.createRange();
        range.selectNodeContents(label);
        const first = range.getClientRects()[0]!;
        const firstLine = first.top + first.height / 2;
        return Math.abs(mark.top + mark.height / 2 - firstLine);
      });
      expect(offset).toBeLessThan(1);
    }
  }
  await page.evaluate(() => document.documentElement.style.removeProperty('font-size'));
  const buttons = section.getByRole('radiogroup', { name: 'Metric' }).locator('label');
  const first = (await buttons.first().boundingBox())!;
  const last = (await buttons.last().boundingBox())!;
  expect(last.y).toBe(first.y);
  expect(last.height).toBe(first.height);
  await buttons.last().click();
  await expect(page.getByLabel('Metric value')).toHaveText('b');
  const group = section.getByRole('radiogroup', { name: 'Period' });
  await group.getByRole('radio').first().press('End');
  await expect(group.getByRole('radio').last()).toBeChecked();
});

for (const [reducedMotion, title] of [
  ['no-preference', 'Segmented fades the hover surface as the selection expands in place'],
  ['reduce', 'Segmented switches immediately with reduced motion']
] as const) {
  test(title, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await page.goto(`${fixture.url}mar-controls.html?theme=dark`);
    const period = page.getByRole('radiogroup', { name: 'Period' });
    const week = period.getByRole('radio', { name: 'Week' });
    await expect(period.locator('.is-selected .mar-segmented-indicator')).toBeVisible();
    await week.hover();

    const { before, start, middle, end } = await week.evaluate(async (element) => {
      const radio = element as HTMLInputElement;
      const option = radio.labels![0]!;
      const group = option.parentElement!;
      const indicator = option.querySelector('.mar-segmented-indicator')!;
      const previous = group.querySelector('.is-selected .mar-segmented-indicator')!;
      // Browsers may serialize the same color as sRGB at rest and OKLab in transition.
      const pixel = document.createElement('canvas').getContext('2d')!;
      pixel.globalCompositeOperation = 'copy';
      const sample = () => {
        pixel.fillStyle = getComputedStyle(option).backgroundColor;
        pixel.fillRect(0, 0, 1, 1);
        const fill = indicator.getBoundingClientRect();
        const target = option.getBoundingClientRect();
        return {
          background: pixel.getImageData(0, 0, 1, 1).data[3],
          opacity: Number(getComputedStyle(indicator).opacity),
          previous: Number(getComputedStyle(previous).opacity),
          scale: fill.width / target.width,
          offset: fill.x + fill.width / 2 - target.x - target.width / 2,
          textWidth: option.querySelector('.mar-segmented-label')!.getBoundingClientRect().width
        };
      };
      await Promise.all(option.getAnimations().map((animation) => animation.finished));
      const before = sample();
      radio.click();
      await Promise.resolve();
      const animations = group.getAnimations({ subtree: true });
      for (const animation of animations) {
        animation.pause();
        animation.currentTime = 0;
      }
      const start = sample();
      for (const animation of animations) animation.currentTime = 50;
      const middle = sample();
      for (const animation of animations) animation.finish();
      return { before, start, middle, end: sample() };
    });

    await expect(week).toBeChecked();
    expect(end).toMatchObject({
      background: 0,
      opacity: 1,
      previous: 0,
      scale: 1
    });
    expect(before.background).not.toBe(end.background);
    expect(middle.offset).toBeCloseTo(0, 2);
    expect(middle.textWidth).toBe(before.textWidth);
    if (reducedMotion === 'reduce') {
      expect(start).toEqual(end);
    } else {
      expect(start).toEqual(before);
      expect(start.scale).toBeCloseTo(0.96, 2);
      expect(middle.scale).toBeGreaterThan(start.scale);
      expect(middle.scale).toBeLessThan(1);
      for (const opacity of [middle.opacity, middle.previous]) {
        expect(opacity).toBeGreaterThan(0);
        expect(opacity).toBeLessThan(1);
      }
      expect(middle.background).not.toBe(before.background);
      expect(middle.background).not.toBe(end.background);
    }
  });
}

test('Segmented keeps the hover surface continuous when selection reverses', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(`${fixture.url}mar-controls.html?theme=dark`);
  const period = page.getByRole('radiogroup', { name: 'Period' });
  const week = period.getByRole('radio', { name: 'Week' });
  await expect(period.locator('.is-selected .mar-segmented-indicator')).toBeVisible();
  await week.hover();

  const { resting, fading, reversed, settled } = await week.evaluate(async (element) => {
    const radio = element as HTMLInputElement;
    const option = radio.labels![0]!;
    const previous = radio
      .closest('[role="radiogroup"]')!
      .querySelector<HTMLInputElement>('input:checked')!;
    const pixel = document.createElement('canvas').getContext('2d')!;
    pixel.globalCompositeOperation = 'copy';
    const background = () => {
      pixel.fillStyle = getComputedStyle(option).backgroundColor;
      pixel.fillRect(0, 0, 1, 1);
      return pixel.getImageData(0, 0, 1, 1).data[3];
    };
    await Promise.all(option.getAnimations().map((animation) => animation.finished));
    const resting = background();

    radio.click();
    await new Promise(requestAnimationFrame);
    let fading = background();
    while (fading === resting && option.getAnimations().length) {
      await new Promise(requestAnimationFrame);
      fading = background();
    }

    // Read both sides of the reversal in the same frame, without seeking the running fade.
    const selectionChanged = new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        observer.disconnect();
        resolve();
      });
      observer.observe(option, { attributes: true, attributeFilter: ['class'] });
    });
    previous.click();
    await selectionChanged;
    const reversed = background();
    await Promise.all(option.getAnimations().map((animation) => animation.finished));
    return { resting, fading, reversed, settled: background() };
  });

  await expect(period.getByRole('radio', { name: 'Day' })).toBeChecked();
  for (const intermediate of [fading, reversed]) {
    expect(intermediate).not.toBe(resting);
    expect(intermediate).toBeGreaterThan(0);
  }
  expect(settled).toBe(resting);
});

test('MAR descriptions stack and wrap inside a narrow container on desktop', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 930 });
  await page.goto(`${fixture.url}mar-controls.html?theme=light`);
  const details = page.locator('dl').filter({ hasText: 'Test fixture' });
  await details.evaluate((element) => element.style.setProperty('inline-size', '260px'));
  const rows = details.locator('.mar-ui-descriptions__item');
  const first = await rows.first().boundingBox();
  const second = await rows.nth(1).boundingBox();
  expect(second!.x).toBeCloseTo(first!.x, 1);
  expect(second!.y).toBeGreaterThan(first!.y);
  await expect(rows.nth(1)).toHaveCSS('border-block-start-width', '1px');
  const label = await rows.nth(1).locator('dt').boundingBox();
  const value = rows.nth(1).locator('dd');
  const valueBox = await value.boundingBox();
  expect(valueBox!.y).toBeGreaterThanOrEqual(label!.y + label!.height);
  expect(await value.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});

for (const width of [1360, 768, 767, 390]) {
  test(`Submenu at the right edge leaves Delete reachable at ${width}px`, async ({
    page
  }, info) => {
    await page.setViewportSize({ width, height: 650 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`${fixture.url}mar-controls.html?submenu`);
    await page.getByRole('button', { name: 'Commands' }).click();
    const move = page.getByRole('menuitem', { name: 'Move to project' });
    const child = page.getByRole('menu', { name: 'Move to project' });
    const remove = page.getByRole('menuitem', { name: 'Delete conversation' });
    await move.hover();
    await expect(child).toBeVisible();
    const row = (await move.boundingBox())!;
    const box = (await child.boundingBox())!;
    await page.screenshot({
      path: info.outputPath('edge.png'),
      clip: { x: Math.max(0, width - 420), y: 0, width: Math.min(width, 420), height: 256 }
    });
    expect(
      await remove.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      })
    ).toBe(true);
    await expect(child).toHaveAttribute('data-side', 'left');
    expect(row.x - box.x - box.width).toBeCloseTo(10, 0);
    expect(box.x).toBeGreaterThanOrEqual(8);
    await page.mouse.move(box.x + box.width + 5, row.y + row.height / 2);
    expect(await child.evaluate((menu) => menu.matches(':hover'))).toBe(true);
    await child.getByRole('menuitem', { name: 'Project 1' }).hover();
    await remove.hover();
    await expect(child).toBeHidden();
    await move.press('ArrowRight');
    await expect(child.getByRole('menuitem', { name: 'Project 1' })).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(move).toBeFocused();
  });
}

test('Submenu prefers right and falls back vertically only when both sides are tight', async ({
  page
}) => {
  await page.setViewportSize({ width: 900, height: 650 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${fixture.url}mar-controls.html?submenu`);
  const commands = page.getByRole('button', { name: 'Commands' });
  await commands.evaluate((button) => {
    button.style.position = 'fixed';
    button.style.left = '55%';
  });
  await commands.click();
  const move = page.getByRole('menuitem', { name: 'Move to project' });
  const child = page.getByRole('menu', { name: 'Move to project' });
  await move.press('ArrowRight');
  await expect(child).toHaveAttribute('data-side', 'right');
  const row = (await move.boundingBox())!;
  const box = (await child.boundingBox())!;
  await page.mouse.move(box.x - 5, row.y + row.height / 2);
  expect(await child.evaluate((menu) => menu.matches(':hover'))).toBe(true);
  const project = child.getByRole('menuitem', { name: 'Project 1' });
  await project.hover();
  // The menu can change width as project names arrive. Keep the pointer on the
  // trigger during reflow so leaving the child is not mistaken for dismissal.
  await move.hover();
  await project.evaluate((item) => {
    item.style.minWidth = '350px';
  });
  await expect(child).toHaveAttribute('data-side', 'left');
  const flipped = (await child.boundingBox())!;
  expect(row.x - flipped.x - flipped.width).toBeCloseTo(10, 0);
  await page.mouse.move(row.x - 5, row.y + row.height / 2 + 6, { steps: 10 });
  expect(await child.evaluate((menu) => menu.matches(':hover'))).toBe(true);
  await child.getByRole('menuitem', { name: 'New project' }).hover();
  await move.hover();
  await project.evaluate((item) => {
    item.style.removeProperty('min-width');
  });
  await expect(child).toHaveAttribute('data-side', 'right');
  await page.setViewportSize({ width: 320, height: 650 });
  await expect(child).toHaveAttribute('data-side', 'bottom');
  await expect(child).toBeInViewport({ ratio: 1 });
  expect(await child.evaluate((menu) => getComputedStyle(menu, '::after').content)).toBe('none');
});

test('Dropdown grows toward the free space when a label expands near the right edge', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 640, height: 600 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${fixture.url}mar-controls.html?command-menu`);
  await page.getByRole('button', { name: 'Commands' }).click();
  const menu = page.getByRole('menu', { name: 'Commands' });
  const rename = menu.getByRole('menuitem').last();
  await expect(rename).toHaveCSS('font-size', '13px');
  const initial = (await menu.boundingBox())!;
  const rowHeight = (await rename.boundingBox())!.height;
  const compact = await rename.evaluate((item) => {
    const label = document.createRange();
    label.selectNodeContents(item);
    const style = getComputedStyle(item);
    return {
      labelAndPadding:
        label.getBoundingClientRect().width +
        parseFloat(style.paddingLeft) +
        parseFloat(style.paddingRight),
      rowWidth: item.getBoundingClientRect().width
    };
  });
  expect(compact.rowWidth).toBeCloseTo(compact.labelAndPadding, 0);
  const row = (await rename.boundingBox())!;
  // One border pixel and five inset pixels on each side.
  expect(row.x - initial.x).toBeCloseTo(6, 0);
  expect(initial.x + initial.width - row.x - row.width).toBeCloseTo(6, 0);
  await menu.screenshot({ path: testInfo.outputPath('compact-dropdown.png') });

  await rename.evaluate((item) => {
    item.textContent = 'Rename this shared workspace and its configuration';
  });
  await expect
    .poll(async () => {
      const { x, width } = (await menu.boundingBox())!;
      return { grew: width > initial.width, shiftedLeft: x < initial.x, inside: x + width <= 632 };
    })
    .toEqual({ grew: true, shiftedLeft: true, inside: true });
  expect((await rename.boundingBox())!.height).toBeCloseTo(rowHeight, 0);

  await page.setViewportSize({ width: 320, height: 600 });
  await rename.evaluate((item) => {
    item.textContent = 'RenameThisSharedWorkspaceAndItsConfiguration'.repeat(3);
  });
  await expect
    .poll(() =>
      menu.evaluate((element) => {
        const { left, right } = element.getBoundingClientRect();
        const content = element.firstElementChild!;
        return left >= 8 && right <= 312 && content.scrollWidth <= content.clientWidth;
      })
    )
    .toBe(true);
  expect((await rename.boundingBox())!.height).toBeGreaterThan(rowHeight);
});

test('Dark Dropdown shows a distinct neutral highlight for pointer and keyboard', async ({
  page
}, testInfo) => {
  await page.goto(`${fixture.url}mar-controls.html?theme=dark&command-menu`);
  const trigger = page.getByRole('button', { name: 'Commands' });
  await trigger.click();
  const menu = page.getByRole('menu', { name: 'Commands' });
  const rename = menu.getByRole('menuitem', { name: 'Rename' });
  const surface = resolvedColorToHex(
    await menu.evaluate((el) => getComputedStyle(el).backgroundColor)
  );
  await expect(rename).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await rename.hover();
  const hover = await rename.evaluate((el) => getComputedStyle(el).backgroundColor);
  const hex = resolvedColorToHex(hover);
  expect(hex).toMatch(/^#([\da-f]{2})\1\1$/u);
  expect(parseInt(hex.slice(1, 3), 16) - parseInt(surface.slice(1, 3), 16)).toBeGreaterThanOrEqual(
    20
  );
  await menu.screenshot({ path: testInfo.outputPath('dropdown-dark-hover.png') });
  await page.mouse.move(0, 0);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveCSS('outline-style', 'none');
  await trigger.click();
  const copy = menu.getByRole('menuitem', { name: 'Copy' });
  await expect(copy).toHaveCSS('outline-style', 'none');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Space');
  await expect(copy).toBeFocused();
  await expect(copy).toHaveCSS('outline-style', 'none');
  await page.keyboard.press('ArrowDown');
  await expect(rename).toBeFocused();
  await expect(rename).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('Escape');
  await trigger.press('ArrowUp');
  await expect(rename).toBeFocused();
  await expect(rename).toHaveCSS('background-color', hover);
  await expect(rename).toHaveCSS('outline-style', 'solid');
});

test('Organization cascader highlights the entire row and shows the confirmed path', async ({
  page
}) => {
  await page.goto(`${fixture.url}mar-controls.html?theme=dark`);
  const owner = page.getByRole('combobox', { name: 'Owner' });
  await owner.click();
  const popup = page.getByRole('dialog', { name: 'Select' });
  const expand = popup.getByRole('button', { name: 'Platform', expanded: false });
  const chooseControl = page
    .getByRole('button', { name: 'Platform', exact: true })
    .and(page.locator('[aria-pressed]'));
  const choose = popup.locator(chooseControl);
  const row = popup.locator('.mar-ui-cascader__row').filter({ has: chooseControl });
  await expect(row).toHaveCSS('border-radius', '6px');
  const hoverFill = await row.evaluate((node) => {
    const probe = document.createElement('div');
    probe.style.backgroundColor = 'var(--mar-ui-overlay-row-hover)';
    node.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  });
  await expand.hover();
  await expect(row).toHaveCSS('background-color', hoverFill);
  await expect(row).toHaveCSS('background-clip', 'padding-box');
  await expect(row).toHaveCSS('border-block-start-width', '1px');
  await expect(row).toHaveCSS('border-block-end-width', '1px');
  for (const button of [choose, expand]) {
    const bounds = (await button.boundingBox())!;
    const area = (await row.boundingBox())!;
    expect([bounds.y, bounds.height]).toEqual([area.y, area.height]);
  }
  await expect(expand).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await choose.hover();
  await expect(row).toHaveCSS('background-color', hoverFill);

  await expand.click();
  const release = popup.getByRole('button', { name: 'Release', exact: true });
  const operations = popup.getByRole('button', { name: 'Operations', expanded: false });
  await expect(operations).toBeVisible();
  const textStart = (button: typeof release) =>
    button.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element.firstChild!);
      return range.getBoundingClientRect().left;
    });
  const selectOperations = popup
    .getByRole('button', { name: 'Operations', exact: true })
    .and(page.locator('[aria-pressed]'));
  await expect(selectOperations).toHaveText('Operations');
  expect(await textStart(release)).toBeCloseTo(await textStart(selectOperations), 0);
  await release.click();
  await expect(owner).toHaveValue('Platform / Release');
  await expect(page.getByLabel('Owner value')).toHaveText('2');
  await owner.click();
  const selectedOption = page.getByRole('button', { name: 'Release', pressed: true, exact: true });
  const selectedRow = popup.locator('.mar-ui-cascader__row').filter({ has: selectedOption });
  await expect(selectedRow).toBeVisible();
  const selectedFill = await selectedRow.evaluate(
    (element) => getComputedStyle(element).backgroundColor
  );
  expect(selectedFill).not.toBe('rgba(0, 0, 0, 0)');
  await popup.getByRole('button', { name: 'Operations', expanded: false }).click();
  await expect(popup.getByRole('button', { name: 'Support', exact: true })).toBeVisible();
  await page.mouse.move(0, 0);
  const browsing = popup.getByRole('button', { name: 'Operations', expanded: true });
  await expect(browsing.locator('..')).not.toHaveCSS('background-color', selectedFill);
  await expect(selectedRow).toHaveCSS('background-color', selectedFill);
  await expect(owner).toHaveValue('Platform / Release');
  await choose.click();
  await expect(owner).toHaveValue('Platform');
  await expect(page.getByLabel('Owner value')).toHaveText('1');
});

for (const theme of ['light', 'dark']) {
  test(`Cascader keeps the selected path and search result on hover in ${theme}`, async ({
    page
  }) => {
    await page.goto(`${fixture.url}mar-controls.html?theme=${theme}`);
    const owner = page.getByRole('combobox', { name: 'Owner' });
    const popup = page.getByRole('dialog', { name: 'Select' });
    await owner.click();
    await popup.getByRole('button', { name: 'Platform', expanded: false }).click();
    await popup.getByRole('button', { name: 'Release', exact: true }).click();
    await owner.click();
    const parent = popup.getByRole('button', { name: 'Platform', expanded: true });
    const leaf = popup.getByRole('button', { name: 'Release', pressed: true });
    await expect(leaf.locator('svg')).toBeVisible();
    await popup.screenshot({ path: test.info().outputPath('selected-leaf.png') });
    const fill = await leaf.locator('..').evaluate((row) => getComputedStyle(row).backgroundColor);
    expect(fill).not.toBe('rgba(0, 0, 0, 0)');
    for (const option of [parent, leaf]) {
      await option.hover();
      await expect(option.locator('..')).toHaveCSS('background-color', fill);
    }
    await owner.fill('Release');
    const match = popup.getByRole('button', { name: 'Platform / Release', pressed: true });
    await match.hover();
    await expect(match.locator('svg')).toBeVisible();
    await expect(match).toHaveCSS('background-color', fill);
    await expect(match).toHaveCSS('background-clip', 'padding-box');
    await expect(page.getByLabel('Owner value')).toHaveText('2');
    await owner.fill('');
    await popup
      .getByRole('button', { name: 'Platform', exact: true })
      .and(page.locator('[aria-pressed=false]'))
      .click();
    await owner.click();
    await expect(
      popup.getByRole('button', { name: 'Platform', pressed: true }).locator('svg')
    ).toBeVisible();
    await popup.screenshot({ path: test.info().outputPath('selected-parent.png') });
    await expect(page.getByLabel('Owner value')).toHaveText('1');
  });
}

test('Cascader starts a new search without editing the confirmed path', async ({ page }) => {
  await page.goto(`${fixture.url}mar-controls.html`);
  const owner = page.getByRole('combobox', { name: 'Owner' });
  await owner.fill('Release');
  await owner.press('Enter');
  await expect(owner).toHaveValue('Platform / Release');
  await owner.click();
  await owner.pressSequentially('Support');
  await expect(owner).toHaveValue('Support');
  await expect(page.getByRole('button', { name: 'Platform / Operations / Support' })).toBeVisible();
  await owner.press('Escape');
  await expect(owner).toHaveValue('Platform / Release');
  await expect(page.getByLabel('Owner value')).toHaveText('2');
  await owner.pressSequentially('Support');
  await owner.press('Enter');
  await expect(owner).toHaveValue('Platform / Operations / Support');
});

test('Cascader arrow navigation starts from the focused expansion row', async ({ page }) => {
  await page.goto(`${fixture.url}mar-controls.html`);
  const owner = page.getByRole('combobox', { name: 'Owner' });
  await owner.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  const popup = page.getByRole('dialog', { name: 'Select' });
  const leaf = popup.getByRole('button', { name: 'Release', exact: true });
  await expect(leaf).toBeFocused();
  await leaf.press('ArrowDown');
  await expect(popup.getByText('Operations', { exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(popup.getByRole('button', { name: 'Operations', expanded: false })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(leaf).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(owner).toBeFocused();
  await expect(page.getByLabel('Owner value')).toBeEmpty();
});

test('Cascader keeps label wrapping stable when a check appears', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto(`${fixture.url}mar-controls.html`);
  const owner = page.getByRole('combobox', { name: 'Owner' });
  const popup = page.getByRole('dialog', { name: 'Select' });
  const leaf = popup.locator('.mar-ui-cascader__column').nth(1).getByRole('button').first();
  const measure = () =>
    leaf.evaluate((button) => {
      button.firstChild!.textContent = 'Engineering';
      return button.getBoundingClientRect().height;
    });
  await owner.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  await expect(leaf).toBeFocused();
  const before = await measure();
  await leaf.press('Enter');
  await expect(owner).toBeFocused();
  await owner.click();
  await expect(leaf).toHaveAttribute('aria-pressed', 'true');
  expect(await measure()).toBe(before);
});

test('Cascader wraps a long branch without squeezing its parent on a narrow screen', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto(`${fixture.url}mar-controls.html`);
  await page.getByRole('combobox', { name: 'Owner' }).click();
  const popup = page.getByRole('dialog', { name: 'Select' });
  await popup.getByRole('button', { name: 'Platform', expanded: false }).click();
  const parent = popup.getByRole('button', { name: 'Platform', expanded: true });
  const branch = popup.getByText('Operations', { exact: true });
  await expect(branch).toHaveCSS('height', '38px');
  await branch.evaluate((button) => {
    button.firstChild!.textContent = 'EngineeringOperations'.repeat(4);
  });
  await expect(parent).toHaveCSS('height', '38px');
  const columns = popup.locator('.mar-ui-cascader__column');
  await expect(columns).toHaveCount(2);
  expect(
    await columns.evaluateAll((items) => items.map((el) => el.scrollWidth - el.clientWidth))
  ).toEqual([0, 0]);
  await popup.getByRole('button', { expanded: false }).click();
  await popup.getByRole('button', { name: 'Support' }).click();
  await expect(page.getByLabel('Owner value')).toHaveText('4');
});

test('Empty range time fields align with both ends of the calendar divider', async ({ page }) => {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${fixture.url}mar-controls.html?theme=light`);
    await page.getByRole('button', { name: 'Calendar', exact: true }).first().click();
    const calendar = page.getByRole('dialog', { name: 'Calendar' });
    // Measure in one frame so the entrance animation cannot skew relative positions.
    const [divider, start, end, confirm] = await calendar
      .locator('.mar-ui-date-picker__footer')
      .evaluate((footer) =>
        [footer, ...footer.querySelectorAll('input,button')].map((el) => {
          const { left, right, top, bottom, width } = el.getBoundingClientRect();
          return { left, right, top, bottom, width };
        })
      );
    if (!divider || !start || !end || !confirm) throw new Error('Incomplete range calendar footer');
    expect(start.left).toBeCloseTo(divider.left, 1);
    expect(end.right).toBeCloseTo(divider.right, 1);
    expect(start.top).toBe(end.top);
    expect(start.width).toBeCloseTo(end.width, 1);
    expect(end.left - start.right).toBeCloseTo(8, 1);
    expect(confirm.top - end.bottom).toBeCloseTo(8, 1);
    expect(confirm.right).toBeCloseTo(divider.right, 1);
  }
});

test('MAR complex fields keep scalar values, explicit commits and localized UI', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${fixture.url}mar-controls.html`);
  const owner = page.getByRole('combobox', { name: 'Owner' });
  await owner.click();
  await owner.fill('Release');
  await owner.press('Enter');
  await expect(page.getByLabel('Owner value')).toHaveText('2');
  await page.getByRole('button', { name: 'Clear', exact: true }).first().click();
  await expect(page.getByLabel('Owner value')).toBeEmpty();
  await owner.click();
  await owner.fill('Platform');
  await owner.press('Enter');
  await expect(page.getByLabel('Owner value')).toHaveText('1');
  const rangeButton = page.getByRole('button', { name: 'Calendar', exact: true }).first();
  await rangeButton.click();
  let calendar = page.getByRole('dialog', { name: 'Calendar' });
  await expect(calendar.locator('.mar-ui-calendar-month')).toHaveCount(1);
  await expect(calendar).toHaveCSS('padding', '0px');
  await expect(calendar.locator('.mar-ui-popup__content')).toHaveCSS('padding', '8px 10px');
  const days = calendar.locator('.mar-ui-calendar-month__days button');
  // The calendar grid retains its reading size; only the footer controls are compact.
  await expect(days.nth(3)).toHaveCSS('font-size', '14px');
  const startTime = calendar.getByLabel('Start time', { exact: true });
  const confirm = calendar.getByRole('button', { name: 'Confirm', exact: true });
  await expect(startTime).toHaveCSS('font-size', '13px');
  await expect(startTime).toHaveCSS('border-top-style', 'solid');
  await expect(confirm).toHaveCSS('font-size', '13px');
  await expect(confirm).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
  await expect(confirm).toBeDisabled();
  await days.nth(3).click();
  await expect(page.getByLabel('Range changes')).toHaveText('0');
  await days.nth(6).click();
  await expect(confirm).toBeEnabled();
  await expect(page.getByLabel('Range value')).toHaveText('0,0');
  await expect(page.getByLabel('Range changes')).toHaveText('0');
  await page.screenshot({ path: testInfo.outputPath('mobile-calendar.png') });
  await page.getByRole('heading', { name: 'MAR controls' }).click();
  await expect(calendar).toBeHidden();
  await expect(page.getByLabel('Range changes')).toHaveText('1');
  await rangeButton.click();
  calendar = page.getByRole('dialog', { name: 'Calendar' });
  await calendar.locator('.mar-ui-calendar-month__days button').nth(2).click();
  await page.keyboard.press('Escape');
  await expect(calendar).toBeHidden();
  await expect(page.getByLabel('Range changes')).toHaveText('1');
  await page.locator('.mar-ui-date-picker__field').first().hover();
  await page.locator('.mar-ui-date-picker').first().getByRole('button', { name: 'Clear' }).click();
  await expect(page.getByLabel('Range value')).toBeEmpty();
  await expect(page.getByLabel('Range changes')).toHaveText('2');
  const timeInput = page.getByRole('textbox', { name: 'Time', exact: true });
  await expect(timeInput).toHaveCSS('font-size', '13px');
  await timeInput.click();
  const timePanel = page.getByRole('dialog', { name: 'Time' });
  await expect(timePanel.getByRole('button', { name: 'Cancel' })).toHaveCSS('font-size', '13px');
  const ten = timePanel
    .getByRole('group', { name: 'Hours' })
    .getByRole('button', { name: '10', exact: true });
  await expect(ten).toHaveCSS('font-size', '13px');
  await ten.click();
  await timePanel
    .getByRole('group', { name: 'Minutes' })
    .getByRole('button', { name: '15', exact: true })
    .click();
  await expect(page.getByLabel('Time value')).toHaveText('10:15');
  await expect(page.getByLabel('Time changes')).toHaveText('0');
  await timePanel.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByLabel('Time value')).toHaveText('10:15');
  await expect(page.getByLabel('Time changes')).toHaveText('1');
  await timeInput.press('ArrowDown');
  const hours = timePanel.getByRole('group', { name: 'Hours' });
  await expect(hours.getByRole('button', { name: '10', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(hours.getByRole('button', { name: '11', exact: true })).toBeFocused();
  await expect(page.getByLabel('Time value')).toHaveText('11:15');
  await timePanel.getByRole('button', { name: 'Cancel' }).click();
  await expect(timeInput).toBeFocused();
  await expect(page.getByLabel('Time value')).toHaveText('10:15');
  await expect(page.getByLabel('Time changes')).toHaveText('1');
  await timeInput.click();
  await timeInput.fill('13:20');
  await page.getByRole('heading', { name: 'MAR controls' }).click();
  await expect(page.getByLabel('Time value')).toHaveText('13:20');
  await expect(page.getByLabel('Time changes')).toHaveText('2');
  await page.getByRole('combobox', { name: 'Minutes' }).click();
  const minute = page.getByRole('option', { name: '00:15' });
  await expect(minute).toHaveCSS('font-size', '13px');
  await minute.click();
  await expect(page.getByLabel('Minute value')).toHaveText('00:15');
  await page.locator('.mar-ui-time-select').getByRole('button', { name: 'Clear' }).click();
  await expect(page.getByLabel('Minute value')).toHaveText('undefined');
  await page.locator('.mar-ui-time-picker').hover();
  await page.locator('.mar-ui-time-picker').getByRole('button', { name: 'Clear' }).click();
  await expect(page.getByLabel('Time value')).toHaveText('null');
  await page.getByRole('button', { name: 'Chinese controls' }).click();
  await expect(page.getByRole('button', { name: '日历' }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: '清空' }).first()).toBeVisible();
});

test('Time select separates keyboard candidates from committed minutes at 320px', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(`${fixture.url}mar-controls.html?theme=dark`);
  const field = page.getByRole('combobox', { name: 'Minutes' });
  const value = page.getByLabel('Minute value');
  await field.click();
  const options = page.getByRole('listbox', { name: 'Minutes' }).getByRole('option');
  await expect(options).toHaveText(['00:05', '00:10', '00:15']);
  await options.nth(1).click();
  await expect(value).toHaveText('00:10');
  await expect(page.locator('.mar-ui-time-select .mar-ui-select__label')).toHaveCSS(
    'font-variant-numeric',
    'tabular-nums'
  );
  for (const [key, index] of [
    ['Home', 0],
    ['End', 2]
  ] as const) {
    await field.click();
    await field.press(key);
    const candidate = options.nth(index);
    await expect(candidate).toBeInViewport({ ratio: 1 });
    await expect(candidate.locator('.mar-ui-option__content')).toHaveCSS(
      'font-variant-numeric',
      'tabular-nums'
    );
    await expect(field).toHaveAttribute(
      'aria-activedescendant',
      (await candidate.getAttribute('id'))!
    );
    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(value).toHaveText('00:10');
    await field.press(key === 'Home' ? 'Escape' : 'Enter');
    await expect(field).toBeFocused();
    await expect(field).toHaveAttribute('aria-expanded', 'false');
    await expect(value).toHaveText(key === 'Home' ? '00:10' : '00:15');
  }
});

test('MAR time picker aligns and separates its footer actions at desktop and mobile widths', async ({
  page
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const english = {
    theme: 'light',
    time: 'Time',
    clear: 'Clear',
    cancel: 'Cancel',
    confirm: 'Confirm',
    hours: 'Hours',
    minutes: 'Minutes',
    surface: '#ffffff'
  };
  for (const { width, theme, time, clear, cancel, confirm, hours, minutes, surface } of [
    { width: 1280, ...english },
    { width: 320, ...english },
    {
      width: 390,
      theme: 'dark',
      time: '时间',
      clear: '清空',
      cancel: '取消',
      confirm: '确定',
      hours: '小时',
      minutes: '分钟',
      surface: '#2b2b2b'
    }
  ]) {
    await page.setViewportSize({ width, height: 720 });
    await page.goto(`${fixture.url}mar-controls.html?theme=${theme}`);
    if (theme === 'dark') await page.getByRole('button', { name: 'Chinese controls' }).click();
    const input = page.getByRole('textbox', { name: 'Time', exact: true });
    await page.locator('.mar-ui-time-picker').hover();
    await page
      .locator('.mar-ui-time-picker')
      .getByRole('button', { name: clear, exact: true })
      .click();
    await input.click();
    const panel = page.getByRole('dialog', { name: time, exact: true });
    const cancelAction = panel.getByRole('button', { name: cancel, exact: true });
    const confirmAction = panel.getByRole('button', { name: confirm, exact: true });
    await expect(confirmAction).toBeDisabled();
    for (const action of [cancelAction, confirmAction]) {
      await expect(action).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(action).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
    }
    expect(
      resolvedColorToHex(await panel.evaluate((el) => getComputedStyle(el).backgroundColor))
    ).toBe(surface);
    const cancelBox = (await cancelAction.boundingBox())!;
    const confirmBox = (await confirmAction.boundingBox())!;
    const panelBox = (await panel.boundingBox())!;
    expect(confirmBox.x - (cancelBox.x + cancelBox.width)).toBeGreaterThanOrEqual(6);
    expect(confirmBox.y).toBe(cancelBox.y);
    expect(confirmBox.height).toBe(cancelBox.height);
    expect(confirmBox.height).toBeGreaterThanOrEqual(26);
    expect(panelBox.x + panelBox.width - (confirmBox.x + confirmBox.width)).toBeGreaterThanOrEqual(
      6
    );

    const hourColumn = panel.getByRole('group', { name: hours });
    const minuteColumn = panel.getByRole('group', { name: minutes });
    expect((await hourColumn.boundingBox())!.width).toBeCloseTo(
      (await minuteColumn.boundingBox())!.width,
      0
    );
    const hourChoice = hourColumn.getByRole('button', { name: '03', exact: true });
    const minuteChoice = minuteColumn.getByRole('button', { name: '03', exact: true });
    expect((await hourChoice.boundingBox())!.width).toBeCloseTo(
      (await minuteChoice.boundingBox())!.width,
      0
    );
    await expect(panel).toHaveCSS('padding', '0px');
    await expect(panel).toHaveCSS('border-radius', width < 768 ? '16px' : '12px');
    await expect(hourChoice).toHaveCSS('border-radius', width < 768 ? '10px' : '6px');
    await expect(hourChoice).toHaveCSS('height', width < 768 ? '38px' : '32px');
    await expect(hourColumn).toHaveCSS('padding-inline-start', '5px');
    await expect(hourColumn).toHaveCSS('height', width < 768 ? '190px' : '160px');
    await expect(hourChoice).toHaveCSS('font-variant-numeric', 'tabular-nums');
    expect((await hourChoice.boundingBox())!.y).toBe((await minuteChoice.boundingBox())!.y);
    await hourChoice.hover();
    await page.mouse.down();
    try {
      await expect(hourChoice).not.toHaveCSS('background-image', 'none');
      await expect(hourChoice).toHaveAttribute('aria-pressed', 'false');
      await expect(confirmAction).toBeDisabled();
    } finally {
      await page.mouse.up();
    }
    await expect(hourChoice).toHaveAttribute('aria-pressed', 'true');
    await expect(hourChoice).toHaveCSS('background-image', 'none');
    await expect(confirmAction).toBeEnabled();
    await expect(confirmAction).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(confirmAction).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
    await panel.screenshot({ path: testInfo.outputPath(`time-picker-${theme}-${width}.png`) });
    await confirmAction.click();
    await expect(input).toHaveValue('03:00');
    await expect(input).toBeFocused();
  }
});

test('MAR single datetime commits local dates and clears to null', async ({ page }) => {
  await page.goto(`${fixture.url}mar-controls.html`);
  const expiration = page.getByRole('region', { name: 'Expiration field' });
  const input = expiration.getByRole('textbox', { name: 'Expires at' });
  const observed = expiration.getByLabel('Expiration value');
  await input.fill('2026-02-30 12:15:00');
  await input.press('Tab');
  await expect(observed).toBeEmpty();
  await input.fill('2026-02-27 12:15:00');
  await input.press('Enter');
  const expected = await page.evaluate(() => new Date(2026, 1, 27, 12, 15).toISOString());
  await expect(observed).toHaveText(expected);
  await expiration.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(observed).toBeEmpty();
  await expect(input).toBeFocused();
});

test('MAR datetime supports calendar navigation without tabbing through every date', async ({
  page
}) => {
  await page.goto(`${fixture.url}mar-controls.html`);
  const picker = page.getByRole('region', { name: 'Expiration field' });
  const input = picker.getByRole('textbox', { name: 'Expires at' });
  await input.fill('2026-01-31 12:15:00');
  await input.press('Enter');
  await input.press('ArrowDown');
  const calendar = picker.getByRole('dialog', { name: 'Calendar' });
  const active = calendar.getByRole('button', { name: '2026-01-31' });
  await expect(active).toBeFocused();
  await expect(calendar.locator('.mar-ui-calendar-month__days button[tabindex="0"]')).toHaveCount(
    1
  );
  await active.press('ArrowRight');
  const nextMonth = calendar.getByRole('button', { name: '2026-02-01' });
  await expect(nextMonth).toBeFocused();
  await expect(nextMonth).toHaveAttribute('data-outside', 'false');
  await nextMonth.press('Enter');
  await expect(input).toHaveValue('2026-02-01 12:15:00');
  await nextMonth.press('Escape');
  await expect(calendar).toBeHidden();
  await expect(input).toBeFocused();
});

test('MAR time commits keyboard edits without needing to click the picker', async ({ page }) => {
  await page.goto(`${fixture.url}mar-controls.html`);
  const input = page.getByRole('textbox', { name: 'Time', exact: true });
  const panel = page.getByRole('dialog', { name: 'Time' });
  const value = page.getByLabel('Time value');
  const changes = page.getByLabel('Time changes');

  await input.focus();
  await input.fill('14:20');
  await expect(panel).toBeVisible();
  await expect(value).toHaveText('08:00');
  await input.press('Enter');
  await expect(panel).toBeHidden();
  await expect(value).toHaveText('14:20');
  await expect(changes).toHaveText('1');

  await input.fill('16:45');
  await page.getByRole('combobox', { name: 'Minutes' }).focus();
  await expect(panel).toBeHidden();
  await expect(value).toHaveText('16:45');
  await expect(changes).toHaveText('2');
});

test('MAR time Escape restores the time from before opening without emitting change', async ({
  page
}) => {
  await page.goto(`${fixture.url}mar-controls.html`);
  const input = page.getByRole('textbox', { name: 'Time', exact: true });
  const timePanel = page.getByRole('dialog', { name: 'Time' });
  const value = page.getByLabel('Time value');
  const changes = page.getByLabel('Time changes');

  await input.scrollIntoViewIfNeeded();
  await input.fill('10:15');
  await input.press('Enter');
  await expect(value).toHaveText('10:15');
  await expect(changes).toHaveText('1');

  await input.press('ArrowDown');
  const hours = timePanel.getByRole('group', { name: 'Hours' });
  await expect(hours.getByRole('button', { name: '10', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(hours.getByRole('button', { name: '11', exact: true })).toBeFocused();
  await expect(value).toHaveText('11:15');
  await page.keyboard.press('Escape');

  await expect(timePanel).toBeHidden();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('10:15');
  await expect(value).toHaveText('10:15');
  await expect(changes).toHaveText('1');
});

test('Escape leaves the active range endpoint and time trigger ready for continued input', async ({
  page
}) => {
  await page.goto(`${fixture.url}mar-controls.html`);
  const end = page.locator('.mar-ui-date-picker').first().getByRole('textbox').last();
  const calendar = page.getByRole('dialog', { name: 'Calendar' });
  await end.click();
  await expect(calendar).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(calendar).toBeHidden();
  await expect(end).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(calendar.locator('[data-day]:focus')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(end).toBeFocused();
  const time = page
    .locator('.mar-ui-time-picker')
    .getByRole('button', { name: 'Time', exact: true });
  await time.focus();
  await expect(page.getByRole('dialog', { name: 'Time' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(time).toBeFocused();
  await expect(time).toHaveAttribute('aria-expanded', 'false');
});

test('MAR date and time do not commit an IME confirmation key', async ({ page }) => {
  await page.goto(`${fixture.url}mar-controls.html`);
  const now = page.getByRole('textbox', { name: 'Time', exact: true });
  const expiration = page.getByRole('textbox', { name: 'Expires at' });
  for (const [field, draft, model, original, popup] of [
    [now, '14:20', 'Time value', '08:00', 'Time'],
    [expiration, '2026-02-27 12:15:00', 'Expiration value', '', 'Calendar']
  ] as const) {
    await field.click();
    await field.fill(draft);
    const panel = page.getByRole('dialog', { name: popup });
    await expect(panel).toBeVisible();
    await field.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
    await expect(page.getByLabel(model)).toHaveText(original);
    await expect(panel).toBeVisible();
    await field.press('Enter');
    await expect(panel).toBeHidden();
    await expect(page.getByLabel(model)).not.toHaveText(original);
  }
});

test('Audit calendar icon opens a keyboard-dismissible picker on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto(`${fixture.url}management-page.html?area=audit`);
  const picker = page.locator('.audit-range-picker');
  await picker.getByRole('button', { name: 'Calendar', exact: true }).click();
  const calendar = picker.getByRole('dialog', { name: 'Calendar' });
  await expect(calendar).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(calendar).toBeHidden();
  await expect(picker.getByRole('textbox').first()).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.managementPageFixture.calls().length)).toBe(1);
});

test('Audit requests one complete range after keyboard selection and dismissal', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${fixture.url}management-page.html?area=audit`);
  const audit = page.locator('.audit-management');
  await expect(audit.getByRole('button', { name: 'Refresh', exact: true })).toBeVisible();
  const calls = () => page.evaluate(() => window.managementPageFixture.calls());
  await page.waitForFunction(() => window.managementPageFixture?.calls().length === 1);
  await page.evaluate(() => window.managementPageFixture.settle(0, true));
  const input = audit.locator('.audit-range-picker input').first();
  await input.press('ArrowDown');
  const calendar = audit.getByRole('dialog', { name: 'Calendar' });
  await expect(calendar.locator('.mar-ui-calendar-month')).toHaveCount(2);
  const date = calendar.locator('[data-day]:focus');
  const first = await date.getAttribute('data-day');
  await date.press('Enter');
  expect(await calls()).toHaveLength(1);
  await date.press('ArrowRight');
  const second = await date.getAttribute('data-day');
  expect(second).not.toBe(first);
  await date.press('Enter');
  expect(await calls()).toHaveLength(1);
  await date.press('Escape');
  await expect(calendar).toBeHidden();
  await expect(input).toBeFocused();
  await expect.poll(async () => (await calls()).length).toBe(2);
  const query = new URL((await calls())[1]!, 'http://fixture').searchParams;
  const pickedDays = await page.evaluate(
    (epochs) =>
      epochs.map((epoch) => {
        const date = new Date(Number(epoch));
        return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
          .map((part) => String(part).padStart(2, '0'))
          .join('-');
      }),
    [query.get('from'), query.get('to')]
  );
  expect(pickedDays).toEqual([first, second]);
});

test('MAR number reports edits immediately but change only on commit', async ({ page }) => {
  await page.goto(`${fixture.url}mar-controls.html`);
  const quantity = page.getByRole('spinbutton', { name: 'Quantity' });
  const observed = page.getByLabel('Quantity value');
  const changes = page.getByLabel('Quantity changes');
  await expect(
    page.getByRole('button', { name: /decrease/i }).locator('[data-test-icon]')
  ).toBeVisible();
  await quantity.fill('9');
  await expect(quantity).toHaveValue('9');
  await expect(observed).toHaveText('3');
  await expect(changes).toBeEmpty();
  await quantity.press('Tab');
  await expect(quantity).toHaveValue('3');
  await expect(changes).toHaveText('2->3');
  await quantity.clear();
  await expect(observed).toHaveText('null');
  await expect(changes).toHaveText('2->3');
  await quantity.press('Enter');
  await expect(changes).toHaveText('2->3,3->null');
});

for (const [width, theme, font, control] of [
  [1280, 'light', '12px', '26px'],
  [390, 'dark', '13px', '32px']
] as const) {
  test(`Remote select uses a compact status row at ${width}px`, async ({ page }, testInfo) => {
    const response = Promise.withResolvers<void>();
    await page.setViewportSize({ width, height: 850 });
    await page.route('**/fixture-remote-options', async (route) => {
      await response.promise;
      await route.fulfill({ json: [] });
    });
    try {
      await page.goto(`${fixture.url}mar-controls.html?remote-select&theme=${theme}`);
      const search = page.getByRole('combobox', { name: 'Remote options' });
      await expect(search).toHaveCSS('font-size', font);
      await search.click();
      const list = page.getByRole('listbox');
      const status = list.locator('.mar-ui-select__empty');
      await expect(list).toHaveAttribute('aria-busy', 'true');
      await expect(status).toHaveCSS('height', control);
      await expect(status.locator('[data-mar-icon="loading-content"]')).toHaveCSS('height', font);
      await expect(list.getByText('No data', { exact: true })).toHaveCount(0);
      response.resolve();
      await expect(list).not.toHaveAttribute('aria-busy');
      const empty = list.getByText('No data', { exact: true });
      await expect(empty).toHaveCSS('font-size', font);
      await expect(empty).toHaveCSS('height', control);
      await list.screenshot({ path: testInfo.outputPath('remote-select-empty.png') });
    } finally {
      response.resolve();
    }
  });

  test(`Cascader fills the form field and uses a compact no-results row at ${width}px`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto(`${fixture.url}mar-controls.html?theme=${theme}`);
    const owner = page.getByRole('combobox', { name: 'Owner' });
    await expect(owner).toHaveCSS('font-size', font);
    const field = page.locator('.mar-ui-form-item__content').filter({ has: owner });
    const controlWidth = (await field.locator('.mar-ui-cascader__field').boundingBox())!.width;
    expect(controlWidth).toBeCloseTo((await field.boundingBox())!.width, 0);
    await owner.scrollIntoViewIfNeeded();
    await expect(owner).toBeInViewport();
    await owner.fill('Unmatched organization');
    const popup = page.getByRole('dialog', { name: 'Select' });
    const empty = popup.getByText('No data', { exact: true });
    await expect(empty).toHaveCSS('font-size', font);
    await expect(empty).toHaveCSS('height', control);
    const emptyWidth = (await popup.boundingBox())!.width;
    await popup.screenshot({ path: testInfo.outputPath('cascader-empty.png') });
    await owner.fill('Release');
    const result = popup.getByRole('button', { name: 'Platform / Release' });
    await expect(result).toBeVisible();
    await expect(result).toHaveCSS('font-size', font);
    await expect(result).toHaveCSS('border-radius', width < 768 ? '10px' : '6px');
    await expect(result).toHaveCSS('min-block-size', width < 768 ? '38px' : '32px');
    await expect(empty).toHaveCount(0);
    expect((await popup.boundingBox())!.width).toBeCloseTo(emptyWidth, 1);
    const column = popup.locator('.mar-ui-cascader__column');
    const initialHeight = (await result.boundingBox())!.height;
    await result.evaluate((button) => {
      button.firstChild!.textContent = 'Platform / ' + 'EngineeringOperations'.repeat(14);
    });
    await expect(column).toBeVisible();
    expect(await column.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    expect((await column.getByRole('button').boundingBox())!.height).toBeGreaterThan(initialHeight);
  });
}

for (const width of [390, 1280]) {
  test(`Picker actions separate the parent choice from expansion at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${fixture.url}mar-controls.html`);
    await page.getByRole('button', { name: 'Calendar', exact: true }).first().click();
    const arrows = page
      .getByRole('dialog', { name: 'Calendar' })
      .locator('.mar-ui-calendar-month__header button:visible');
    await expect(arrows.first()).toBeVisible();
    for (const arrow of await arrows.all()) {
      const bounds = (await arrow.boundingBox())!;
      expect(Math.min(bounds.width, bounds.height)).toBeGreaterThanOrEqual(24);
    }
    // A standalone picker may not inherit the host's compact size token.
    await arrows
      .first()
      .evaluate((button) => button.style.setProperty('--mar-ui-compact-control-size', 'initial'));
    const standalone = (await arrows.first().boundingBox())!;
    expect(Math.min(standalone.width, standalone.height)).toBeGreaterThanOrEqual(24);
    await page.keyboard.press('Escape');
    const owner = page.getByRole('combobox', { name: 'Owner' });
    await owner.click();
    const choose = page.getByText('Platform', { exact: true });
    const expand = page.getByRole('button', { name: 'Platform', expanded: false });
    const box = (await choose.boundingBox())!;
    const adjacent = (await expand.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(24);
    expect(adjacent.width).toBeGreaterThanOrEqual(24);
    expect(box.height).toBeCloseTo(adjacent.height, 0);
    expect(box.x + box.width).toBeLessThanOrEqual(adjacent.x);
    await choose.click({ position: { x: box.width / 2, y: 3 } });
    await expect(page.getByLabel('Owner value')).toHaveText('1');
    await owner.click();
    await page.getByRole('button', { name: 'Platform', expanded: true }).click();
    await expect(page.getByRole('button', { name: 'Release', exact: true })).toBeVisible();
    await expect(page.getByLabel('Owner value')).toHaveText('1');
  });
}
