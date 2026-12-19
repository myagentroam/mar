import { expect, test } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/mar-input.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

test.describe('Touch input typography', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  for (const standalone of [false, true]) {
    test(`iOS sets the focus zoom policy before editing and preserves gesture events (standalone=${standalone})`, async ({
      page
    }) => {
      await page.addInitScript((installed) => {
        Object.defineProperty(navigator, 'standalone', { value: installed });
        Object.defineProperty(navigator, 'userAgent', {
          value: installed
            ? 'iPhone AppleWebKit Mobile'
            : 'iPhone AppleWebKit Version/18.0 Mobile Safari/604.1'
        });
      }, standalone);
      await page.goto(`${fixture.url}mar-input.html`);
      const viewport = page.locator('meta[name=viewport]');
      const initial = 'width=device-width, initial-scale=1';
      const guarded = `${initial}, maximum-scale=1`;
      const field = page.getByRole('textbox', { name: 'Query' });
      const resting = standalone ? initial : guarded;
      await expect(viewport).toHaveAttribute('content', resting);
      await field.tap();
      await expect(field).toBeFocused();
      await expect(field).toHaveCSS('font-size', '13px');
      await expect(viewport).toHaveAttribute('content', guarded);
      if (standalone) await expect(viewport).toHaveAttribute('content', initial);
      await expect(field).toBeFocused();
      await field.blur();
      await field.focus();
      await expect(viewport).toHaveAttribute('content', guarded);
      await field.blur();
      await expect(viewport).toHaveAttribute('content', resting);
      await field.focus();
      await expect(viewport).toHaveAttribute('content', guarded);
      const gesture = await page.evaluate(() => {
        const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')!;
        function touches(type: string, count: number) {
          const event = new Event(type, { bubbles: true, cancelable: true });
          Object.defineProperty(event, 'touches', { value: Array.from({ length: count }) });
          if (!document.dispatchEvent(event)) throw new Error('Pinch was cancelled');
        }
        touches('touchstart', 2);
        const atStart = viewport.content;
        // A focus transfer before the first scale change must not re-arm the limit.
        document.querySelector('textarea')!.focus();
        const afterFocus = viewport.content;
        touches('touchend', 1);
        document.querySelector<HTMLInputElement>('#query')!.focus();
        const oneRemaining = viewport.content;
        touches('touchcancel', 0);
        return { atStart, afterFocus, oneRemaining };
      });
      expect(gesture).toEqual({ atStart: resting, afterFocus: resting, oneRemaining: resting });
      await field.blur();
      await field.focus();
      await expect(viewport).toHaveAttribute('content', guarded);
      await field.blur();
      await page.evaluate(() =>
        Object.defineProperty(window.visualViewport!, 'scale', { value: 1.5 })
      );
      await field.focus();
      await expect(viewport).toHaveAttribute('content', resting);
    });
  }

  test('Safari leaves an explicit viewport limit unchanged', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'standalone', { value: false });
      Object.defineProperty(navigator, 'userAgent', {
        value: 'iPhone AppleWebKit Version/18.0 Mobile Safari/604.1'
      });
    });
    await page.route('**/mar-input.html', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        body: (await response.text()).replace('initial-scale=1', 'initial-scale=1, maximum-scale=4')
      });
    });
    await page.goto(`${fixture.url}mar-input.html`);
    await page.getByRole('textbox', { name: 'Query' }).tap();
    await expect(page.locator('meta[name=viewport]')).toHaveAttribute(
      'content',
      'width=device-width, initial-scale=1, maximum-scale=4'
    );
  });

  test('Single and multiline fields retain their respective sizes across focus', async ({
    page
  }) => {
    await page.goto(`${fixture.url}mar-input.html`);
    const action = page.getByRole('button', { name: 'Search', exact: true });
    await expect(action).toHaveCSS('font-size', '13px');
    for (const name of ['Query', 'Notes', 'Search terms']) {
      const field = page.getByRole('textbox', { name });
      const size = name === 'Notes' ? '14px' : '13px';
      await expect(field).toHaveCSS('font-size', size);
      await field.tap();
      await expect(field).toBeFocused();
      await expect(page.locator('meta[name=viewport]')).toHaveAttribute(
        'content',
        'width=device-width, initial-scale=1'
      );
      await expect(field).toHaveCSS('font-size', size);
    }
    await page.setViewportSize({ width: 915, height: 412 });
    await expect(action).toHaveCSS('font-size', '12px');
    await expect(page.getByRole('textbox', { name: 'Query' })).toHaveCSS('font-size', '12px');
    await expect(page.getByRole('textbox', { name: 'Notes' })).toHaveCSS('font-size', '14px');
  });
});

test('MAR input preserves composition through a parent render and emits a single committed value', async ({
  page
}) => {
  await page.goto(`${fixture.url}mar-input.html`);
  const field = page.getByRole('textbox', { name: 'Query' });
  const events = page.getByRole('status', { name: 'Input events' });
  const body = field.locator('..');
  await expect(field).toHaveValue('Initial');
  await field.fill('Search');
  await expect(body).toHaveCSS('padding-inline-end', '1px');
  await expect(events).toHaveText('model:Search|input:Search');
  await field.press('Tab');
  await expect(events).toHaveText('model:Search|input:Search|change:Search');
  // Tab may leave the field group entirely; Clear is only visible on focus or hover.
  await field.focus();
  await page.getByRole('button', { name: 'Clear' }).focus();
  await page.keyboard.press('Space');
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('');
  const cleared = 'model:Search|input:Search|change:Search|model:|change:|clear|input:';
  await expect(events).toHaveText(cleared);
  await expect(body).toHaveCSS('padding-inline-end', '7px');

  const phase = Number(await field.getAttribute('data-phase'));
  await field.evaluate((element: HTMLInputElement) => {
    element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    element.value = '文件';
    element.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
  });
  await expect(field).toHaveAttribute('data-phase', String(phase + 1));
  await expect(field).toHaveValue('文件');
  await expect(events).toHaveText(cleared);
  await field.evaluate((element) => {
    element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    element.dispatchEvent(new InputEvent('input', { bubbles: true }));
  });
  await expect(events).toHaveText(`${cleared}|model:文件|input:文件`);
});

test('MAR textarea grows and shrinks within autosize bounds and counts native maxlength units', async ({
  page
}) => {
  await page.goto(`${fixture.url}mar-input.html`);
  const field = page.getByRole('textbox', { name: 'Notes' });
  await expect(field).toHaveValue('First line');
  await expect(field).toHaveCSS('overflow-y', 'hidden');
  const initialHeight = await field.evaluate((element) => element.clientHeight);
  await field.fill('😀\nsecond');
  await expect(page.getByText('9 / 60', { exact: true })).toBeVisible();
  await expect
    .poll(() => field.evaluate((element) => element.clientHeight))
    .toBeGreaterThan(initialHeight);
  await field.fill('One\nTwo\nThree\nFour');
  await expect(field).toHaveCSS('overflow-y', 'auto');
  const cappedHeight = await field.evaluate((element) => {
    const style = getComputedStyle(element);
    return Math.ceil(
      3 * parseFloat(style.lineHeight) +
        parseFloat(style.paddingTop) +
        parseFloat(style.paddingBottom)
    );
  });
  await expect.poll(() => field.evaluate((element) => element.clientHeight)).toBe(cappedHeight);
  await field.fill('One\nTwo\nThree\nFour\nFive');
  await expect(field).toHaveValue('One\nTwo\nThree\nFour\nFive');
  await expect.poll(() => field.evaluate((element) => element.clientHeight)).toBe(cappedHeight);
  await field.fill('First line');
  await expect.poll(() => field.evaluate((element) => element.clientHeight)).toBe(initialHeight);
});

test('MAR input and appended action have a shared frame and independent hover and focus', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 480 });
  await page.goto(`${fixture.url}mar-input.html`);
  const group = page.locator('.search-group');
  const field = group.getByRole('textbox', { name: 'Search terms' });
  const button = group.getByRole('button', { name: 'Search' });
  const idleFrame = await group.evaluate((element) => getComputedStyle(element).boxShadow);
  const idleBackground = await button.evaluate(
    (element) => getComputedStyle(element).backgroundColor
  );
  await field.hover();
  await expect(group).not.toHaveCSS('box-shadow', idleFrame);
  await button.hover();
  await expect(group).toHaveCSS('box-shadow', idleFrame);
  await expect(button).not.toHaveCSS('background-color', idleBackground);
  await expect(button).toHaveCSS('border-top-width', '0px');
  const bounds = await group.evaluate((element) => {
    const frame = element.getBoundingClientRect();
    const action = element.querySelector('button')!.getBoundingClientRect();
    return { top: action.top - frame.top, right: frame.right - action.right };
  });
  expect(bounds.top).toBeCloseTo(1, 3);
  expect(bounds.right).toBeCloseTo(1, 3);
  await group.screenshot({ path: testInfo.outputPath('append-hover.png') });
  await field.focus();
  await page.mouse.move(0, 0);
  await expect(group).not.toHaveCSS('box-shadow', idleFrame);
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  await expect(group).toHaveCSS('box-shadow', idleFrame);
  await expect(button).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('status', { name: 'Search actions' })).toHaveText('1');
});

test('MAR field text does not inherit the weight of its filter label', async ({ page }) => {
  await page.goto(`${fixture.url}mar-input.html`);
  const field = page.getByRole('textbox', { name: 'Workspace' });
  await expect(page.locator('label[for="resource"]')).toHaveCSS('font-weight', '600');
  expect(await field.evaluate((el) => getComputedStyle(el, '::placeholder').fontWeight)).toBe(
    '400'
  );
  await field.fill('My workspace');
  await expect(field).toHaveCSS('font-weight', '400');
  await expect(page.getByText('Owner type', { exact: true })).toHaveCSS('font-weight', '400');
});
