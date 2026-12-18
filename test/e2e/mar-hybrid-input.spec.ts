import { expect, test, type Locator } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

// @test-covers packages/mar-ui/components/form/field-frame.css
// @test-covers packages/mar-ui/components/cascader/MarCascader.vue
// @test-covers packages/mar-ui/components/select/MarSelect.vue
// Skip before creating a page: WebKit rejects Blink launch arguments.
test.skip(
  ({ browserName }) => browserName !== 'chromium',
  'Hybrid pointer emulation requires Blink settings.'
);

// Keep the mouse primary while advertising a second, coarse pointer.
test.use({
  launchOptions: {
    args: [
      '--blink-settings=availablePointerTypes=6,primaryPointerType=4,availableHoverTypes=2,primaryHoverType=2'
    ]
  }
});

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture([
    'test/e2e/support/mar-controls.html',
    'test/e2e/support/mar-select.html'
  ]);
});
test.afterAll(async () => {
  await fixture?.close();
});

test.beforeEach(async ({ page }) => {
  expect(
    await page.evaluate(
      () => matchMedia('(hover: hover) and (pointer: fine) and (any-pointer: coarse)').matches
    )
  ).toBe(true);
});

async function tapClear(field: Locator, arrow: Locator) {
  const clear = field.getByRole('button', { name: 'Clear', exact: true });
  await expect(clear).toHaveCSS('opacity', '1');
  await expect(arrow).toBeHidden();
  await clear.scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await clear.boundingBox())!;
  // Playwright's hasTouch would change the primary pointer to coarse.
  const page = field.page();
  const session = await page.context().newCDPSession(page);
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: x + width / 2, y: y + height / 2 }]
  });
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(clear).toHaveCount(0);
  await expect(arrow).toBeVisible();
}

test('Hybrid Select shows Clear before the first tap', async ({ page }) => {
  await page.goto(`${fixture.url}mar-select.html`);
  const field = page.locator('.mar-ui-select').filter({
    has: page.getByRole('combobox', { name: 'Git branches' })
  });
  await tapClear(field, field.locator('.mar-ui-select__suffix > .mar-ui-select__icon'));
  await expect(page.getByTestId('branches')).toHaveText('[]');
});

test('Hybrid Cascader keeps Clear visible after losing focus', async ({ page }) => {
  await page.goto(`${fixture.url}mar-controls.html`);
  const owner = page.getByRole('combobox', { name: 'Owner' });
  await owner.click();
  await page.getByRole('button', { name: 'Platform', expanded: false }).click();
  await page.getByRole('button', { name: 'Release', exact: true }).click();
  await expect(owner).toHaveValue('Platform / Release');
  await page.mouse.move(0, 0);
  await owner.blur();
  const field = page.locator('.mar-ui-cascader__field').filter({ has: owner });
  await tapClear(field, field.locator('.mar-ui-cascader__arrow'));
  await expect(owner).toHaveValue('');
});
