import { expect, test } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
import { json, mockConsoleApi } from './support/web-console-api.js';

// @test-covers packages/web-core/src/styles/theme.css
// @test-covers packages/web-core/src/styles/mar-ui-theme.css
// @test-covers packages/web-core/src/view/workbench/WorkbenchAside.vue
// @test-covers packages/web-core/src/view/workbench/WorkbenchSurface.vue
// @test-covers packages/mar-ui/components/segmented/MarSegmented.vue

function luminance(color: string, background: string): number {
  const hex = resolvedColorToHex(color);
  // Inset edges are painted over the opaque field fill, not over black.
  const base = resolvedColorToHex(background);
  const opacity = hex.length === 9 ? Number.parseInt(hex.slice(7), 16) / 255 : 1;
  const linear = (offset: number) => {
    const foreground = Number.parseInt(hex.slice(offset, offset + 2), 16);
    const backdrop = Number.parseInt(base.slice(offset, offset + 2), 16);
    const channel = (foreground * opacity + backdrop * (1 - opacity)) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
}

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/new-session-group.html');
});
test.afterAll(async () => await fixture?.close());

function contrastRatio(color: string, background: string) {
  const a = luminance(color, background);
  const b = luminance(background, background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const readColor = (shadow: string) => shadow.match(/(?:rgba?\(|color\(srgb )[^)]+\)/u)?.[0] ?? '';

// @test-covers packages/web-core/src/view/AuthenticationUnavailable.vue
test('Offline recovery keeps the login surface and a reachable retry on short screens', async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 280 });
  await page.addInitScript(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  await mockConsoleApi(page, 'MANAGED', [], []);
  let online = false;
  await page.route('**/api/auth/me', (route) =>
    online ? json(route, { authenticated: false }) : route.abort('connectionfailed')
  );
  await page.goto(`${fixture.url}new-session-group.html?docs`);
  const panel = page.getByRole('region', { name: 'Sign-in status unavailable' });
  await expect(panel).toHaveCSS('border-width', '0px');
  await expect(panel).toHaveCSS('box-shadow', 'none');
  await expect(panel.getByRole('heading')).toHaveCSS('text-align', 'center');
  await expect(panel.getByRole('link', { name: 'Open documentation' })).toHaveAttribute(
    'href',
    '/docs/en-US/getting-started/overview'
  );
  const retry = panel.getByRole('button', { name: 'Retry connection' });
  await retry.focus();
  await expect(retry).toBeInViewport({ ratio: 0.99 });
  const bounds = (await retry.boundingBox())!;
  expect(bounds.width).toBeCloseTo((await panel.boundingBox())!.width, 1);
  expect(
    await page.locator('.console-shell').evaluate((el) => el.scrollWidth - el.clientWidth)
  ).toBe(0);
  online = true;
  await retry.press('Enter');
  await expect(page.locator('input[autocomplete=username]')).toBeVisible();
  expect((await page.locator('button[type=submit]').boundingBox())!.height).toBe(bounds.height);
});

for (const theme of ['dark', 'daylight'] as const) {
  test(`Empty login fields keep a readable edge through hover and keyboard focus in ${theme}`, async ({
    page
  }) => {
    await page.addInitScript((value) => localStorage.setItem('mar.theme', value), theme);
    await mockConsoleApi(page, 'MANAGED', [], []);
    await page.route('**/api/auth/me', (route) => json(route, { authenticated: false }));
    await page.goto(`${fixture.url}new-session-group.html`);
    const account = page.locator('input[autocomplete="username"]');
    const password = page.locator('input[autocomplete="current-password"]');
    const frame = page.locator('.mar-ui-input').filter({ has: account });
    await expect(page.locator('html')).toHaveCSS(
      'color-scheme',
      theme === 'dark' ? 'dark' : 'light'
    );
    const panel = page.locator('.gate-panel');
    await expect(panel).toHaveCSS('border-width', '0px');
    await expect(panel).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(panel.locator('h1')).toHaveCSS('text-align', 'center');
    await expect(frame).toHaveCSS('min-height', '42px');
    await expect(account).toHaveValue('');
    const surface = await frame.evaluate((element) => getComputedStyle(element).backgroundColor);
    const contrast = async () => {
      const shadow = await frame.evaluate((element) => getComputedStyle(element).boxShadow);
      return contrastRatio(readColor(shadow), surface);
    };
    const resting = await contrast();
    expect(resting).toBeGreaterThanOrEqual(3);
    await account.hover();
    const hovered = await contrast();
    expect(hovered).toBeGreaterThan(resting);
    await password.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(account).toBeFocused();
    expect(await contrast()).toBeGreaterThan(hovered);
    await expect(frame).toHaveCSS('outline-style', 'none');
    await account.fill('demo');
    await page.mouse.move(0, 0);
    await page.keyboard.press('Tab');
    await expect(password).toBeFocused();
    expect(await contrast()).toBe(resting);
  });

  test(`Workbench divider and input boundaries stay distinct in ${theme}`, async ({
    page
  }, info) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await page.addInitScript((value) => localStorage.setItem('mar.theme', value), theme);
    await mockConsoleApi(page, 'MANAGED', ['history.read', 'turn.start'], [], 'DIRECTORY', true);
    await page.route('**/api/auth/me', (route) =>
      json(route, { authenticated: true, userId: 1, username: 'admin', isAdmin: true })
    );
    await page.route('**/api/nodes/node-1/workbench-capabilities', (route) =>
      json(route, {
        manifest: {
          manifestVersion: 1,
          observedAt: 1,
          conversation: { available: true, reasonCode: null },
          files: { available: true, reasonCode: null },
          sessionGroups: { apiVersion: 1 }
        }
      })
    );
    await page.goto(`${fixture.url}new-session-group.html`);
    const resources = page.locator('.workspace-tree');
    await resources.getByRole('button', { name: /node-1/ }).click();
    await resources.getByRole('button', { name: 'project' }).click();

    const aside = page.locator('.workspace-aside .workbench-aside');
    await expect(aside).toBeVisible();
    const bottom = ({ y, height }: { y: number; height: number }) => y + height;
    const frameBottom = bottom((await page.locator('.workbench').boundingBox())!);
    const dividerColor = await aside.evaluate(
      (element) => getComputedStyle(element).borderLeftColor
    );
    await expect(aside).toHaveCSS('border-left-width', '1px');
    for (const panel of [page.locator('.conversation-sidebar'), aside]) {
      expect(bottom((await panel.boundingBox())!)).toBeCloseTo(frameBottom, 1);
    }
    for (const [divider, edge] of [
      [page.locator('.mar-workbench-sidebar'), 'right'],
      [page.locator('.conversation-sidebar'), 'right'],
      [aside.locator('.workbench-aside-header'), 'bottom'],
      [aside.locator('.file-explorer > .explorer-toolbar'), 'bottom']
    ] as const) {
      await expect(divider).toHaveCSS(`border-${edge}-color`, dividerColor);
      await expect(divider).toHaveCSS(`border-${edge}-width`, '1px');
    }

    const categories = page.locator('.conversation-sidebar').getByRole('radiogroup');
    const trackBorder = await categories.evaluate(
      (element) => getComputedStyle(element).borderTopColor
    );
    await expect(categories).toHaveCSS('border-top-width', '1px');
    // Tabs use a selection fill, not the independent outline of an input or segmented track.
    const activeTab = aside.locator('.mar-tab-strip-item:has([aria-selected="true"])');
    const inactiveTab = aside.locator('.mar-tab-strip-item:has([aria-selected="false"])').first();
    const { selection, standardEdge, dividerToken } = await aside.evaluate((element) => {
      const probe = document.createElement('span');
      element.append(probe);
      const resolve = (name: string) => {
        probe.style.color = `var(${name})`;
        return getComputedStyle(probe).color;
      };
      const colors = {
        selection: resolve('--mar-fill-selection'),
        standardEdge: resolve('--mar-border-default'),
        dividerToken: resolve('--mar-workbench-divider')
      };
      probe.remove();
      return colors;
    });
    expect(dividerColor).toBe(dividerToken);
    await expect(activeTab).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
    await expect(inactiveTab).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(activeTab).toHaveCSS('background-color', selection);
    const panel = await aside.evaluate((element) => getComputedStyle(element).backgroundColor);
    const inputWrappers = [
      resources.locator('.workspace-tree-filter .mar-ui-input'),
      page.locator('.session-search .mar-ui-input'),
      aside.locator('.file-display-filter.mar-ui-input')
    ];
    const contrast = (color: string, background = panel) => contrastRatio(color, background);
    for (const wrapper of inputWrappers) {
      await expect(wrapper).toBeVisible();
      const { border, background } = await wrapper.evaluate((element) => {
        const style = getComputedStyle(element);
        return { border: style.boxShadow, background: style.backgroundColor };
      });
      const borderColor = readColor(border);
      expect(borderColor).toBe('rgba(0, 0, 0, 0)');
      expect(contrast(borderColor, background)).toBe(1);
      expect(contrast(background)).toBeGreaterThan(1);
      await wrapper.hover();
      const hoverContrast = async () => {
        const shadow = await wrapper.evaluate((element) => getComputedStyle(element).boxShadow);
        return contrast(readColor(shadow), background);
      };
      await expect.poll(hoverContrast).toBeGreaterThan(contrast(trackBorder, background));
      // Check the actual composite of the 14% hover edge in each palette.
      expect(await hoverContrast()).toBeCloseTo(theme === 'dark' ? 1.5 : 1.33, 1);
      await page.mouse.move(0, 0);
    }
    expect(trackBorder).not.toBe(dividerColor);
    if (theme === 'dark') {
      await expect(page.locator('.conversation-panel')).toHaveCSS(
        'background-color',
        'rgb(22, 22, 22)'
      );
      await expect(page.locator('.composer-shell')).toHaveCSS(
        'background-color',
        'rgb(37, 37, 37)'
      );
      // Compare with the standard edge, not the toolbar's deliberately muted track.
      expect(contrast(dividerColor)).toBeGreaterThanOrEqual(1.3);
      expect(contrast(dividerColor)).toBeLessThan(contrast(standardEdge));
    }
    const newSession = page
      .locator('.conversation-sidebar')
      .getByRole('button', { name: '新建会话', exact: true });
    const { fill, border, rowHover, primaryFill } = await newSession.evaluate((button) => {
      const probe = document.createElement('span');
      button.append(probe);
      const color = (token: string) => {
        probe.style.color = `var(${token})`;
        return getComputedStyle(probe).color;
      };
      const palette = {
        fill: color('--mar-session-create-fill'),
        border: color('--mar-session-create-border'),
        rowHover: color('--mar-fill-row-hover'),
        primaryFill: color('--mar-control-primary-bg')
      };
      probe.remove();
      return palette;
    });
    await expect(newSession).toHaveCSS('background-color', fill);
    expect(contrast(fill)).toBeGreaterThan(1);
    expect(fill).not.toBe(rowHover);
    const filter = page.locator('.session-search .mar-ui-input');
    const filterFill = await filter.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(contrast(filterFill)).toBeLessThan(contrast(fill));
    expect(contrast(fill)).toBeLessThan(contrast(selection));
    expect(contrast(border)).toBeGreaterThan(contrast(trackBorder));
    await expect(newSession).toHaveCSS('border-top-color', border);
    await newSession.hover();
    const liveFill = async () =>
      contrast(await newSession.evaluate((element) => getComputedStyle(element).backgroundColor));
    await expect.poll(liveFill).toBeGreaterThan(contrast(fill));
    await expect(newSession).not.toHaveCSS('background-color', selection);
    expect(await liveFill()).toBeLessThan(contrast(primaryFill));
    await expect(newSession).toHaveCSS('border-top-color', border);
    await page.mouse.move(0, 0);
    const fileInput = inputWrappers[2]!;
    const textbox = fileInput.getByRole('textbox');
    await textbox.focus();
    await expect(textbox).toBeFocused();
    const focusColor = await fileInput.evaluate((element) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--mar-control-focus)';
      element.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    await expect
      .poll(async () =>
        readColor(await fileInput.evaluate((element) => getComputedStyle(element).boxShadow))
      )
      .toBe(focusColor);
    expect(contrast(focusColor)).toBeGreaterThanOrEqual(3);
    await expect(textbox).toHaveCSS('outline-style', 'none');
    await textbox.blur();

    const conversation = page.locator('.workspace-grid > .conversation-panel');
    const watch = Promise.withResolvers<void>();
    await page.route('**/api/agent-sessions/session-1/watch*', async (route) => {
      await watch.promise;
      return route.fallback();
    });
    const loading = conversation.getByRole('status', { name: '正在加载会话记录…' });
    const composer = conversation.locator('.composer-host');
    const composerBottom = async () => bottom((await composer.boundingBox())!);
    try {
      await page.locator('.conversation-sidebar .session-row').first().click();
      await expect(loading).toBeVisible();
      await expect.poll(composerBottom).toBeCloseTo(frameBottom - 8, 1);
    } finally {
      watch.resolve();
    }
    await expect(loading).toBeHidden();
    await expect(conversation.locator('.assistant_message').first()).toBeVisible();
    await expect.poll(composerBottom).toBeCloseTo(frameBottom - 8, 1);

    await page.screenshot({
      path: info.outputPath('workbench-boundaries.png'),
      animations: 'disabled'
    });
  });
}
