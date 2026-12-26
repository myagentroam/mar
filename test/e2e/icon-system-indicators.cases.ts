import { fixture } from './support/icon-system-fixture.js';
import { expect, test } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';

for (const width of [390, 1280]) {
  for (const theme of ['dark', 'light']) {
    test(`Navigation group keeps dedicated themed icons and matched outer strokes: ${theme} ${width}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(
        `${fixture.url}icon-system.html?navigation=full&theme=${theme}${width === 390 ? '&mobile=1' : ''}`
      );
      const rail = page.locator('.activity-rail');
      if (width === 390) await page.getByTestId('workbench-brand').getByRole('button').click();
      const role = width === 390 ? 'menuitemradio' : 'button';
      const chat = page.getByRole(role, { name: 'Conversations', exact: true });
      const icon = chat.locator('svg[data-mar-icon="conversation"]');
      const work = page.getByRole(role, { name: 'Work', exact: true });
      // Conversations share the Work navigation entry, even in the expanded icon fixture.
      if (width === 390) {
        await expect(work).toBeChecked();
        await expect(chat).not.toBeChecked();
      } else {
        await expect(work).toHaveAttribute('aria-current', 'page');
        await expect(chat).not.toHaveAttribute('aria-current', 'page');
      }
      await expect(icon).toBeVisible();
      await expect(icon).toHaveAttribute('aria-hidden', 'true');
      const workIcon = work.locator('[data-mar-icon=workspace]');
      await expect(workIcon).toHaveCSS(
        'stroke',
        await work.evaluate((el) => getComputedStyle(el).color)
      );
      await expect(icon).toHaveCSS(
        'width',
        await workIcon.evaluate((el) => getComputedStyle(el).width)
      );
      const expectedStroke = await chat.evaluate((item, mobile) => {
        if (!mobile) return getComputedStyle(item).color;
        const probe = document.createElement('span');
        probe.style.color = 'var(--mar-ui-text-secondary)';
        item.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      }, width === 390);
      await expect(icon).toHaveCSS('stroke', expectedStroke);
      // The sparkle keeps its own stroke width outside the navigation menu too.
      await expect(page.locator('[data-mar-icon="automation"] path').last()).toHaveAttribute(
        'stroke-width',
        '1.55'
      );
      if (width === 390) await page.keyboard.press('Escape');
      const appsEntry = rail.getByRole('button', { name: 'MAR Mini Apps', exact: true });
      const diagnostics = rail.getByRole('button', { name: 'Web performance diagnostics' });
      const help = rail.getByRole('link', { name: 'Help', exact: true });
      const appsIcon = appsEntry.locator('[data-mar-icon="mini-apps"]');
      await expect(appsIcon).toBeVisible();
      if (width === 390) {
        // Compare the drawn outlines, not the differently sized SVG canvases.
        const outlineHeight = (svg: SVGSVGElement) =>
          (svg.getBBox().height + parseFloat(getComputedStyle(svg).strokeWidth)) *
          svg.getScreenCTM()!.d;
        const appsHeight = await appsIcon.evaluate(outlineHeight);
        const inboxHeight = await rail
          .locator('[data-mar-icon="activity-inbox"]')
          .evaluate(outlineHeight);
        expect(Math.abs(appsHeight - inboxHeight)).toBeLessThan(1);
        await expect(diagnostics).toHaveCount(0);
        await expect(help).toHaveCount(0);
      } else {
        await expect(diagnostics.locator('[data-mar-icon="info"]')).toBeVisible();
        const helpIcon = help.locator('[data-mar-icon="help"]');
        await expect(helpIcon).toBeVisible();
        await expect(helpIcon).toHaveCSS('stroke-width', '1.75px');
      }
      const group = rail.locator(
        'button.nav-menu-button > svg.mar-icon, button.nav-menu-button .nav-item-content > svg.mar-icon, .activity-center-trigger > svg.mar-icon'
      );
      await expect(group).toHaveCount(width === 390 ? 2 : 8);
      const strokes = await group.evaluateAll((icons) =>
        icons.map((icon) => ({
          name: icon.getAttribute('data-mar-icon'),
          width: icon.getBoundingClientRect().width,
          strokes: [...icon.querySelectorAll<SVGGraphicsElement>('path, rect, circle')]
            .filter((part) => getComputedStyle(part).stroke !== 'none')
            .map((part) => {
              const matrix = part.getScreenCTM()!;
              return (
                parseFloat(getComputedStyle(part).strokeWidth) * Math.hypot(matrix.a, matrix.b)
              );
            })
        }))
      );
      for (const { name, width: iconWidth, strokes: parts } of strokes) {
        if (name !== 'mini-apps' && name !== 'info') expect(iconWidth, name ?? '').toBe(22);
        else expect(iconWidth, name ?? '').toBeGreaterThan(0);
        expect(parts.length, name ?? '').toBeGreaterThan(0);
        if (name === 'automation') expect(parts).toHaveLength(2);
        for (const stroke of parts) {
          expect(stroke, name ?? '').toBeCloseTo((1.55 * iconWidth) / 24, 2);
        }
      }
      await rail.screenshot({ path: testInfo.outputPath('navigation-group.png') });
    });
  }
}
for (const [theme, width] of [
  ['dark', 390],
  ['light', 1280]
] as const) {
  test(`Shared icon catalog inherits color and stays inside its canvas: ${theme}`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${fixture.url}icon-system.html?theme=${theme}`);
    const gallery = page.locator('.icon-review-grid');
    await expect(gallery).toBeVisible();
    await expect(gallery.locator('[data-mar-icon="automation"] path').first()).toHaveCSS(
      'stroke-width',
      '1.75px'
    );
    const graphics = await gallery.locator('svg[data-mar-icon]').evaluateAll(async (elements) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 90;
      const context = canvas.getContext('2d', { willReadFrequently: true })!;
      const results = [];
      for (const element of elements) {
        const svg = element as SVGSVGElement;
        const viewBox = svg.viewBox.baseVal;
        const style = getComputedStyle(svg);
        const sample = svg.cloneNode(true) as SVGSVGElement;
        // A padded canvas exposes clipped paint without overestimating rotated path bounds.
        sample.setAttribute('viewBox', '-3 -3 30 30');
        sample.setAttribute('width', '90');
        sample.setAttribute('height', '90');
        sample.style.color = style.color;
        const image = new Image();
        image.src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(sample))}`;
        await image.decode();
        context.clearRect(0, 0, 90, 90);
        context.drawImage(image, 0, 0);
        const { data } = context.getImageData(0, 0, 90, 90);
        let visible = false;
        let fits = true;
        for (let y = 0; y < 90; y++) {
          for (let x = 0; x < 90; x++) {
            if (data[(y * 90 + x) * 4 + 3]! < 128) continue;
            visible = true;
            if (x < 9 || x >= 81 || y < 9 || y >= 81) fits = false;
          }
        }
        results.push({
          name: svg.dataset.marIcon!,
          themed: style.stroke === style.color,
          canvas: [viewBox.x, viewBox.y, viewBox.width, viewBox.height],
          visible,
          fits
        });
      }
      return results;
    });
    expect(graphics.length).toBeGreaterThan(0);
    for (const graphic of graphics) {
      expect(graphic, graphic.name).toMatchObject({
        themed: true,
        canvas: [0, 0, 24, 24],
        visible: true,
        fits: true
      });
    }
  });

  test(`Visibility controls share the eye family without changing their behavior: ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto(`${fixture.url}icon-system.html?visibility-controls=1&theme=${theme}`);
    const passwordToggle = page.getByRole('button', { name: 'Show password', exact: true });
    const secretShow = page.getByRole('button', { name: 'Show Secret', exact: true });
    const secretHide = page.getByRole('button', { name: 'Hide Secret', exact: true });
    const password = page.getByPlaceholder('Example password');

    await expect(password).toHaveAttribute('type', 'password');
    await expect(passwordToggle.locator('svg')).toHaveAttribute('data-mar-icon', 'view-off');
    await expect(secretShow.locator('svg')).toHaveAttribute('data-mar-icon', 'view');
    await passwordToggle.click();
    await secretShow.click();
    await expect(password).toHaveAttribute('type', 'text');
    await expect(passwordToggle.locator('svg')).toHaveAttribute('data-mar-icon', 'view');
    await expect(secretHide.locator('svg')).toHaveAttribute('data-mar-icon', 'view-off');
    await expect(page.getByText('fixture-secret', { exact: true })).toBeVisible();
    await page.getByTestId('visibility-controls').screenshot({
      path: testInfo.outputPath('visibility-controls.png')
    });
    await secretHide.click();
    await expect(page.getByText('fixture-secret', { exact: true })).toHaveCount(0);
  });
}
test('Activity rail keeps separate hover surfaces for icon actions and navigation', async ({
  page
}) => {
  for (const [theme, hoverOverlay, rowHover, selection] of [
    ['dark', 'rgba(255, 255, 255, 0.1)', 'rgb(46, 46, 46)', 'rgb(55, 55, 55)'],
    ['light', 'rgba(0, 95, 214, 0.08)', 'rgb(232, 241, 255)', 'rgb(220, 233, 255)']
  ] as const) {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${fixture.url}icon-system.html?navigation=1&theme=${theme}`);
    const rail = page.locator('.activity-rail');
    const diagnostics = rail.getByRole('button', { name: 'Web performance diagnostics' });
    const work = rail.getByRole('button', { name: 'Work', exact: true });
    await diagnostics.hover();
    await expect(diagnostics).toHaveCSS('background-color', hoverOverlay);
    await expect(diagnostics).toHaveAttribute('aria-expanded', 'false');
    await expect(work).toHaveAttribute('aria-current', 'page');
    await expect(work).toHaveCSS('background-color', selection);
    await work.hover();
    await expect(work).toHaveCSS('background-color', selection);
    const inactive = rail.getByRole('button', { name: 'Conversations', exact: true });
    await inactive.hover();
    await expect(inactive).toHaveCSS('background-color', rowHover);

    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(`${fixture.url}icon-system.html?navigation=1&theme=${theme}&mobile=1`);
    await expect(rail.getByRole('link', { name: 'Help', exact: true })).toHaveCount(0);
    const logo = page.getByRole('button', { name: 'MyAgentRoam menu' });
    await logo.hover();
    await expect(logo).toHaveCSS('background-color', hoverOverlay);
  }
});
for (const { theme, locale } of [
  { theme: 'dark', locale: 'zh-CN' },
  { theme: 'light', locale: 'en-US' }
]) {
  for (const width of [320, 390, 430, 1024, 1280]) {
    test(`Activity badges do not move or cover navigation icons: ${theme} ${locale} ${width}`, async ({
      page
    }, testInfo) => {
      const mobile = width < 768;
      await page.setViewportSize({ width, height: 900 });
      const url = `${fixture.url}icon-system.html?navigation=1&theme=${theme}&locale=${locale}${mobile ? '&mobile=1' : ''}`;
      await page.goto(`${url}&count=0`);
      const buttons = page.locator('.activity-rail nav button');
      const trigger = page.locator('.activity-center-trigger');
      await expect(trigger).toBeVisible();
      const baseline = await buttons.evaluateAll((elements) =>
        elements.map((element) => element.getBoundingClientRect().toJSON())
      );
      await page.goto(`${url}&count=99&unread=1&unreadCount=120`);
      const badge = trigger.locator('.activity-entry-count');
      const running = trigger.locator('.activity-entry-running');
      await expect(badge).toHaveText('99+');
      await expect(running).toBeVisible();
      await expect(trigger).toHaveAttribute('aria-description', /99|120/);
      await expect(badge).toHaveCSS('pointer-events', 'none');
      const positions = await buttons.evaluateAll((elements) =>
        elements.map((element) => element.getBoundingClientRect().toJSON())
      );
      expect(positions).toEqual(baseline);
      const bounds = (await badge.boundingBox())!;
      const navigation = (await page.locator('.activity-rail nav').boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(navigation.x);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(navigation.x + navigation.width);
      const otherIcons = await buttons
        .locator('.mar-icon:not([data-mar-icon="activity-inbox"])')
        .evaluateAll((elements) =>
          elements.map((element) => element.getBoundingClientRect().toJSON())
        );
      for (const icon of otherIcons) {
        const overlaps =
          bounds.x < icon.right &&
          bounds.x + bounds.width > icon.left &&
          bounds.y < icon.bottom &&
          bounds.y + bounds.height > icon.top;
        expect(overlaps).toBe(false);
      }
      if (mobile) await expect(trigger).toHaveCSS('width', '36px');
      await trigger.click();
      await expect(trigger).toHaveAttribute('aria-expanded', 'true');
      await expect(running).toBeVisible();
      await expect(badge).toBeVisible();
      const selectedBackground = await trigger.evaluate(
        (element) => getComputedStyle(element).backgroundColor
      );
      expect(await badge.evaluate((element) => getComputedStyle(element).boxShadow)).toContain(
        selectedBackground
      );
      if (mobile) await trigger.click();
      else await trigger.press('Escape');
      if (mobile)
        await page.screenshot({
          path: testInfo.outputPath(`activity-${width}.png`),
          clip: { x: 0, y: 0, width, height: 84 }
        });
    });
  }
  test(`Mobile activity unread-only and running indicators: ${theme} ${locale}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 900 });
    const url = `${fixture.url}icon-system.html?navigation=1&mobile=1&theme=${theme}&locale=${locale}`;
    await page.goto(`${url}&count=1&unread=1`);
    const trigger = page.locator('.activity-center-trigger');
    await expect(trigger.locator('.activity-entry-count')).toHaveText('1');
    await expect(trigger.locator('.activity-entry-running')).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('activity-one-unread.png'),
      clip: { x: 0, y: 0, width: 390, height: 84 }
    });
    await page.goto(`${url}&count=0&unread=1`);
    const badge = trigger.locator('.activity-entry-count');
    await expect(badge).toHaveText('1');
    await expect(trigger.locator('.activity-entry-running')).toHaveCount(0);
    const icon = (await trigger.locator('[data-mar-icon="activity-inbox"]').boundingBox())!;
    const marker = (await badge.boundingBox())!;
    expect(marker.x).toBeLessThan(icon.x + icon.width);
    expect(marker.x + marker.width).toBeGreaterThan(icon.x + icon.width);
    expect(marker.y).toBeLessThan(icon.y + icon.height / 2);
    await page.screenshot({
      path: testInfo.outputPath('activity-unread-only.png'),
      clip: { x: 0, y: 0, width: 390, height: 84 }
    });
    await trigger.click();
    await page.getByRole('tab', { name: locale === 'zh-CN' ? /^通知/ : /^Notifications/ }).click();
    await page.locator('.workbench-notification-mark-all').click();
    await expect(badge).toHaveCount(0);
  });
}
for (const theme of ['dark', 'light']) {
  for (const count of [0, 1, 99, 120]) {
    test(`Desktop activity badge preserves unread count and centered rail: ${theme}, ${count}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width: 1024, height: 900 });
      await page.goto(
        `${fixture.url}icon-system.html?navigation=1&theme=${theme}&locale=en-US&count=${count}&unread=1&unreadCount=${count || 1}`
      );
      const trigger = page.locator('.activity-center-trigger');
      const badge = trigger.locator('.activity-entry-count');
      await expect(badge).toHaveText(count > 99 ? '99+' : String(count || 1));
      await expect(trigger).toHaveAttribute('aria-description', new RegExp(`${count || 1} unread`));
      const geometry = await badge.evaluate((element) => {
        const nav = element.closest('nav')!;
        const rect = element.getBoundingClientRect();
        const navRect = nav.getBoundingClientRect();
        return {
          scrollWidth: nav.scrollWidth,
          clientWidth: nav.clientWidth,
          left: rect.left,
          right: rect.right,
          navLeft: navRect.left,
          navRight: navRect.right
        };
      });
      expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth);
      expect(geometry.left).toBeGreaterThanOrEqual(geometry.navLeft);
      expect(geometry.right).toBeLessThanOrEqual(geometry.navRight);
      const rail = (await page.locator('.activity-rail').boundingBox())!;
      for (const icon of [
        trigger.locator('[data-mar-icon="activity-inbox"]'),
        page.locator('.nav-menu-button [data-mar-icon="workspace"]')
      ]) {
        const bounds = (await icon.boundingBox())!;
        expect(Math.abs(bounds.x + bounds.width / 2 - rail.x - rail.width / 2)).toBeLessThanOrEqual(
          1
        );
      }
      if (count === 1)
        await page.locator('.activity-rail').screenshot({ path: testInfo.outputPath('rail.png') });
    });
  }
}
test('Narrow desktop sidebar width includes the activity rail', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 900 });
  await page.goto(`${fixture.url}icon-system.html?navigation=1&locale=en-US&count=99&unread=1`);
  const badge = page.locator('.activity-center-trigger .activity-entry-count');
  await expect(badge).toHaveText('1');
  const widths = await badge.evaluate((element) => {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    const probe = document.createElement('div');
    probe.style.width = 'var(--mar-workbench-sidebar-total-width)';
    root.append(probe);
    const total = probe.getBoundingClientRect().width;
    probe.remove();
    return {
      total,
      rail: Number.parseFloat(style.getPropertyValue('--mar-activity-rail-width')),
      sidebar: Number.parseFloat(style.getPropertyValue('--mar-workbench-sidebar-width')),
      width: element.clientWidth,
      contentWidth: element.scrollWidth
    };
  });
  expect(widths.total).toBe(widths.rail + widths.sidebar);
  expect(widths.rail).toBe(52);
  expect(widths.contentWidth).toBeLessThanOrEqual(widths.width);
});
test('Current navigation marker survives the keyboard focus ring in forced colors', async ({
  page
}) => {
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await page.goto(`${fixture.url}icon-system.html?navigation=full&theme=dark`);
  const work = page.getByRole('button', { name: 'Work', exact: true });
  await expect(work).toHaveAttribute('aria-current', 'page');
  await work.focus();
  await work.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(work).toBeFocused();
  await expect(work).toHaveCSS('outline-style', 'solid');
  const marker = () => work.evaluate((el) => getComputedStyle(el, '::after').borderTopStyle);
  expect(await marker()).toBe('dashed');
  await work.press('Tab');
  await expect(work).not.toBeFocused();
  expect(await marker()).toBe('dashed');
});
test('Desktop badge overflow does not intercept adjacent content and navigation can scroll', async ({
  page
}) => {
  await page.setViewportSize({ width: 800, height: 320 });
  await page.goto(`${fixture.url}icon-system.html?navigation=1&locale=en-US&count=99&unread=1`);
  const nav = page.locator('.activity-rail nav');
  const badge = page.locator('.activity-center-trigger .activity-entry-count');
  await expect(badge).toBeVisible();
  const railBounds = (await page.locator('.activity-rail').boundingBox())!;
  const workspaceIcon = (await page
    .locator('.nav-menu-button [data-mar-icon="workspace"]')
    .boundingBox())!;
  expect(
    Math.abs(workspaceIcon.x + workspaceIcon.width / 2 - railBounds.x - railBounds.width / 2)
  ).toBeLessThanOrEqual(1);
  const point = await badge.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const rail = element.closest('.activity-rail')!.getBoundingClientRect();
    const target = document.createElement('button');
    target.id = 'badge-adjacent-target';
    Object.assign(target.style, {
      position: 'fixed',
      left: `${rail.right}px`,
      top: `${rect.top}px`,
      width: '18px',
      height: `${rect.height}px`
    });
    document.body.append(target);
    return { x: rail.right + 5, y: rect.top + rect.height / 2 };
  });
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id, point)).toBe(
    'badge-adjacent-target'
  );
  await page.mouse.move(
    workspaceIcon.x + workspaceIcon.width / 2,
    workspaceIcon.y + workspaceIcon.height / 2
  );
  await page.mouse.wheel(0, 300);
  await expect.poll(() => nav.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  const scroll = await nav.evaluate((element) => ({
    scrollHeight: element.scrollHeight,
    height: element.clientHeight,
    scrollWidth: element.scrollWidth,
    width: element.clientWidth
  }));
  expect(scroll.scrollHeight).toBeGreaterThan(scroll.height);
  expect(scroll.scrollWidth).toBeLessThanOrEqual(scroll.width);
});
test('Conversation disclosure arrows share MAR geometry and retain nested keyboard toggles', async ({
  page
}) => {
  await page.goto(`${fixture.url}icon-system.html?disclosure=1`);
  const details = page.locator('.conversation-record-group').first();
  const summary = details.locator(':scope > summary');
  const icon = summary.locator(':scope > svg[data-mar-icon="chevron-right"]');
  await expect(icon).toBeVisible();
  await expect(icon).toHaveAttribute('aria-hidden', 'true');
  expect(await summary.evaluate((el) => getComputedStyle(el, '::before').content)).toBe('none');
  await icon.click();
  await expect(details).toHaveAttribute('open', '');
  await expect
    .poll(() => icon.evaluate((el) => getComputedStyle(el).transform))
    .toBe('matrix(0, 1, -1, 0, 0, 0)');
  const nested = details.locator(':scope > details').first();
  const nestedSummary = nested.locator(':scope > summary');
  await expect(nestedSummary.locator('svg[data-mar-icon="chevron-right"]')).toBeVisible();
  await nestedSummary.focus();
  await page.keyboard.press('Enter');
  await expect(nested).toHaveAttribute('open', '');
  await summary.focus();
  await page.keyboard.press('Space');
  await expect(details).not.toHaveAttribute('open');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await icon.evaluate((el) => getComputedStyle(el).transitionDuration)).toBe('0s');
});
test('Usage records are directly accessible in newest-first order without column sorting', async ({
  page
}) => {
  await page.goto(`${fixture.url}icon-system.html?usage=1`);
  await expect(page.getByRole('heading', { name: 'Usage records', exact: true })).toBeVisible();
  const table = page
    .getByRole('table')
    .filter({ has: page.getByRole('columnheader', { name: 'Time', exact: true }) });
  const timeHeader = table.getByRole('columnheader', { name: 'Time', exact: true });
  await expect(timeHeader).toBeVisible();
  await expect(table.getByRole('columnheader').getByRole('button')).toHaveCount(0);
  await expect(
    table
      .locator('tbody')
      .getByRole('row')
      .getByRole('cell', { name: /model$/ })
  ).toHaveText(['Z - Latest model', 'A - Earlier model']);
});
test('Quick-open disclosures replace browser markers without losing keyboard access', async ({
  page
}) => {
  await page.route('**/api/**', (route) =>
    route.fulfill({
      status: 503,
      json: { code: 'FIXTURE_QUERY_FAILED', message: 'Fixture query unavailable' }
    })
  );
  await page.goto(`${fixture.url}icon-system.html?quick-open=1`);
  await page.getByRole('textbox', { name: 'Quick Open', exact: true }).fill('missing');
  const details = page.locator('details').first();
  const summary = details.locator(':scope > summary');
  const icon = summary.locator('svg[data-mar-icon="chevron-right"]');
  await expect(icon).toBeVisible();
  expect(await summary.evaluate((el) => getComputedStyle(el).listStyleType)).toBe('none');
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(details).toHaveAttribute('open', '');
  await expect
    .poll(() => icon.evaluate((el) => getComputedStyle(el).transform))
    .toBe('matrix(0, 1, -1, 0, 0, 0)');
  await page.keyboard.press('Space');
  await expect(details).not.toHaveAttribute('open');
});
for (const theme of ['daylight', 'dark']) {
  for (const width of [1280, 390]) {
    test(`Terminal and workspace session close controls match in ${theme} at ${width}px`, async ({
      page
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.route('**/api/terminals**', (route) =>
        route.fulfill({
          json:
            route.request().method() === 'POST'
              ? {
                  terminal: {
                    id: 'fixture-terminal',
                    workspaceId: 'project',
                    profileId: 'shell',
                    state: 'RUNNING',
                    latestSequence: 0
                  }
                }
              : { terminals: [] }
        })
      );
      await page.goto(
        `${fixture.url}icon-system.html?terminal=1&compare-tabs=1${theme === 'daylight' ? '&theme=light' : ''}`
      );
      if (width > 767) await page.getByRole('button', { name: 'Expand terminal' }).click();
      const session = page.getByRole('button', { name: 'Close Session', exact: true });
      const terminal = page.getByRole('button', { name: 'Close terminal 1', exact: true });
      await expect(session).toBeVisible();
      await expect(terminal).toBeVisible();
      await expect(session).toHaveClass(/\bmar-tab-close\b/u);
      await expect(terminal).toHaveClass(/\bmar-tab-close\b/u);
      const metrics = (element: HTMLElement) => {
        const style = getComputedStyle(element);
        const icon = getComputedStyle(element.querySelector('svg')!);
        return [
          style.width,
          style.height,
          style.borderRadius,
          style.color,
          icon.width,
          icon.height
        ];
      };
      expect(await terminal.evaluate(metrics)).toEqual(await session.evaluate(metrics));
      await session.hover();
      const sessionHover = await session.evaluate((element) => {
        const style = getComputedStyle(element);
        return [style.color, style.backgroundColor];
      });
      // Check each hover from outside the targets so pending tooltip handoffs cannot race.
      await page.mouse.move(0, 0);
      await expect(page.getByRole('tooltip')).toHaveCount(0);
      await terminal.hover();
      expect(
        await terminal.evaluate((element) => {
          const style = getComputedStyle(element);
          return [style.color, style.backgroundColor];
        })
      ).toEqual(sessionHover);
      if (width > 767) await expect(page.getByRole('tooltip')).toHaveText('Close terminal 1');
      await page.mouse.move(0, 0);
      await page.getByRole('tab', { name: 'Session', exact: true }).press('Tab');
      await expect(session).toBeFocused();
      await expect(session).toHaveCSS('outline-style', 'solid');
      const sessionOutline = await session.evaluate((element) => {
        const style = getComputedStyle(element);
        return [style.outlineWidth, style.outlineColor];
      });
      await expect(session).toHaveCSS('outline-offset', '-2px');
      await page.getByRole('tab', { name: 'Terminal 1', exact: true }).press('Tab');
      await expect(terminal).toBeFocused();
      await expect(terminal).toHaveCSS('outline-style', 'solid');
      await expect(terminal).toHaveCSS('outline-offset', '-2px');
      expect(
        await terminal.evaluate((element) => {
          const style = getComputedStyle(element);
          return [style.outlineWidth, style.outlineColor];
        })
      ).toEqual(sessionOutline);
    });
  }
}
test('Aside add menu lists Terminal before Browser', async ({ page }) => {
  await page.route('**/api/terminals**', (route) => route.fulfill({ json: { terminals: [] } }));
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${fixture.url}icon-system.html?terminal=1&compare-tabs=1&aside-tools=1`);
    await page.getByRole('button', { name: 'Add Aside tab' }).click();
    await expect(
      page.getByRole('menu', { name: 'Add Aside tab' }).getByRole('menuitem')
    ).toHaveText(['Terminal', 'Browser']);
  }
});
test('Terminal close icons preserve accessible names and close only the selected terminal', async ({
  page
}) => {
  const closed: string[] = [];
  await page.route('**/api/terminals**', async (route) => {
    if (route.request().method() === 'DELETE') {
      closed.push(new URL(route.request().url()).pathname);
      await route.fulfill({ status: 204 });
    } else if (route.request().method() === 'POST') {
      await route.fulfill({
        json: {
          terminal: {
            id: 'fixture-terminal',
            workspaceId: 'project',
            profileId: 'shell',
            state: 'RUNNING',
            latestSequence: 0
          }
        }
      });
    } else {
      await route.fulfill({ json: { terminals: [] } });
    }
  });
  await page.goto(`${fixture.url}icon-system.html?terminal=1`);
  const close = page.getByRole('button', { name: 'Close terminal 1', exact: true });
  await expect(close).toBeVisible();
  await expect(close.locator('svg[data-mar-icon="close"][aria-hidden="true"]')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(close.locator('svg')).toHaveCSS('width', '14px');
  await expect(page.locator('.terminal-tab-add svg')).toHaveCSS('width', '18px');
  await close.focus();
  await page.keyboard.press('Enter');
  await expect(close).toHaveCount(0);
  expect(closed).toEqual(['/api/terminals/fixture-terminal']);
});
test('Terminal creation leaves shell selection to the Node even with multiple profiles', async ({
  page
}) => {
  const opens: unknown[] = [];
  await page.route('**/api/terminals**', async (route) => {
    if (route.request().method() === 'POST') {
      opens.push(route.request().postDataJSON());
      await route.fulfill({
        json: {
          terminal: {
            id: `fixture-terminal-${opens.length}`,
            workspaceId: 'project',
            profileId: 'shell',
            state: 'RUNNING',
            latestSequence: 0
          }
        }
      });
    } else {
      await route.fulfill({ json: { terminals: [] } });
    }
  });
  for (const theme of ['light', 'dark']) {
    for (const width of [320, 390, 430]) {
      const start = opens.length;
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        `${fixture.url}icon-system.html?terminal=1&multipleProfiles=1&theme=${theme}`
      );
      await expect(page.getByRole('tab', { name: 'Terminal 1', exact: true })).toBeVisible();
      const header = page.locator('.admin-terminal-header');
      await expect(header.getByRole('combobox')).toHaveCount(0);
      await expect(header.locator('.admin-terminal-actions')).toHaveCount(0);
      const add = header.getByRole('button', { name: 'New terminal', exact: true });
      await expect(add).toBeInViewport({ ratio: 1 });
      expect(await header.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await add.click();
      await expect(page.getByRole('tab', { name: 'Terminal 2', exact: true })).toBeVisible();
      expect(opens).toHaveLength(start + 2);
      for (const request of opens.slice(start)) expect(request).not.toHaveProperty('profileId');
    }
  }
});
test('Touch usage counts reveal exact values and cache details without requiring focus', async ({
  browser
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    await page.goto(`${fixture.url}icon-system.html?usage=1&touch-details=1`);
    const overview = page.locator('.overview-cell').first();
    const input = overview.locator('.usage-count').nth(0);
    const cache = overview.locator('.usage-count').nth(1);
    const hint = page.locator('[role="tooltip"]:visible');
    await expect(input).not.toContainText('1,234,567');
    await input.tap();
    await expect(hint).toHaveText('1,234,567');
    await cache.tap();
    await expect(hint).toContainText('Cache read tokens: 345,678');
    await expect(hint).toContainText('Cache write tokens: 2,345');
    await expect(hint).toHaveCount(1);
    await overview.locator('h3').tap();
    await expect(hint).toHaveCount(0);
  } finally {
    await context.close();
  }
});
test('Usage chart hover details do not create a focus outline', async ({ page }) => {
  for (const theme of ['light', 'dark']) {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture.url}icon-system.html?usage=1&theme=${theme}`);
      await expect(
        page.getByRole('heading', { name: 'Usage statistics', exact: true })
      ).toBeVisible();
      await expect(
        page.getByText('Agent usage for the current account', { exact: true })
      ).toBeVisible();
      const bucket = page.locator('.trend-bucket').first();
      const hint = page.locator('[role="tooltip"]:visible');
      await bucket.hover();
      await expect(hint).toContainText('Input tokens:');
      await expect(bucket).not.toBeFocused();
      await expect(bucket.locator('.bucket-hit-area')).toHaveCSS('stroke', 'none');
      await page.getByRole('heading', { name: 'Usage statistics', exact: true }).hover();
      await expect(hint).toHaveCount(0);
    }
  }
});
test('Usage chart dimensions do not leak into calendar icons', async ({ page }) => {
  await page.goto(`${fixture.url}icon-system.html?usage=1`);
  const chart = page.locator('[data-testid="usage-statistics"] svg.usage-trend-chart');
  await expect(chart).toBeVisible();
  const chartSize = await chart.evaluate((svg) => ({
    height: svg.getBoundingClientRect().height,
    expected: 8 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
  }));
  expect(chartSize.height).toBeCloseTo(chartSize.expected, 0);
  await expect(page.locator('.mar-ui-loading[data-variant=page]')).toBeHidden();
  await page.getByRole('combobox', { name: 'Time range', exact: true }).click();
  await page.getByRole('option', { name: 'Custom range', exact: true }).click();
  await page.getByPlaceholder('Start time', { exact: true }).click();
  const arrow = page
    .locator('.mar-ui-date-picker__popup:visible [data-mar-icon="chevron-left"]:visible')
    .first();
  await expect(arrow).toBeVisible();
  const height = await arrow.evaluate((svg) => Number.parseFloat(getComputedStyle(svg).height));
  expect(height).toBeGreaterThan(0);
  expect(height).toBeLessThanOrEqual(24);
});
test('Management errors render a MAR service icon outside the component tree', async ({ page }) => {
  await page.goto(`${fixture.url}icon-system.html?failure=1`);
  await page
    .getByTestId('management')
    .getByRole('button', { name: 'View email templates', exact: true })
    .click();
  const message = page.locator('.mar-message');
  await expect(message).toContainText('Template request failed');
  await expect(message.locator('[data-mar-icon="error"]')).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Email templates', exact: true })).toBeVisible();
});
test('Session search clear and busy guards preserve their behavior', async ({ page }) => {
  await page.goto(`${fixture.url}icon-system.html`);
  const search = page.locator('.session-search input');
  const action = page.locator('.session-search .mar-ui-input .session-search-button');
  const bounds = await action.boundingBox();
  const magnifier = page.locator(
    '.session-search .mar-ui-input [data-mar-icon="search"]:not(button *)'
  );
  const refresh = action.locator('[data-mar-icon="refresh"]');
  await expect(magnifier).toBeVisible();
  await expect(refresh).toBeVisible();
  await expect(action).toHaveAccessibleName('Refresh workspace sessions');
  await action.click();
  await expect(page.getByTestId('searched')).toHaveText('refreshed');
  await search.fill('review');
  await expect(magnifier).toBeVisible();
  await expect(action.locator('[data-mar-icon="search"]')).toBeVisible();
  await expect(action).toHaveAccessibleName('Search sessions');
  await search.press('Enter');
  await expect(page.getByTestId('searched')).toHaveText('review');
  await expect(refresh).toBeVisible();
  await expect(action).toHaveAccessibleName('Refresh search results');
  await search.fill('updated');
  await expect(action).toHaveAccessibleName('Search sessions');
  await action.click();
  await expect(page.getByTestId('searched')).toHaveText('updated');
  await search.hover();
  expect(await action.boundingBox()).toEqual(bounds);
  await page.locator('.session-search [data-mar-icon="clear-input"]').click();
  await expect(search).toHaveValue('');
  await expect(magnifier).toBeVisible();
  await expect(refresh).toBeVisible();
  await expect(action).toHaveAccessibleName('Refresh workspace sessions');
  expect(await action.boundingBox()).toEqual(bounds);
  await expect(page.getByTestId('searched')).toHaveText('');
  const limitQuery = 'a'.repeat(160);
  await search.fill(limitQuery);
  await search.press('Enter');
  await expect(page.getByTestId('searched')).toHaveText(limitQuery);
  await search.press('End');
  await search.press('b');
  await expect(search).toHaveValue(limitQuery);
  await expect(action).toHaveAccessibleName('Refresh search results');
  await page.goto(`${fixture.url}icon-system.html?busy=1`);
  await expect(page.locator('.session-search button[type="submit"]')).toBeDisabled();
  await expect(magnifier).toBeVisible();
  await expect(refresh).toHaveCount(0);
  await expect(action.locator('[data-mar-icon="loading-action"]')).toBeVisible();
  await search.fill('busy');
  await search.press('Enter');
  await expect(page.getByTestId('searched')).toHaveText('');
  await search.fill('');
  await search.press('Enter');
  await expect(page.getByTestId('searched')).toHaveText('');

  await page.goto(`${fixture.url}icon-system.html?offline=1`);
  const create = page.locator('.new-session-button');
  await expect(create).toBeDisabled();
  const disabled = await create.evaluate((el) => getComputedStyle(el).color);
  await create.hover();
  await expect(create.locator('[data-mar-icon="session-add"]')).toHaveCSS('color', disabled);
  await expect(action).toBeDisabled();
});
for (const theme of ['dark', 'light']) {
  test(`Node connection markers follow the state color in ${theme}`, async ({ page }, info) => {
    for (const state of ['offline', 'ready']) {
      const url = `${fixture.url}icon-system.html?remote-desktop-icons=1&theme=${theme}`;
      await page.mouse.move(0, 0);
      await page.goto(state === 'offline' ? `${url}&offline` : url);
      const tree = page.getByTestId('resource-tree');
      const dot = tree.locator(`.state-dot.${state}`);
      await expect(dot).toBeVisible();
      await expect(dot).toHaveCSS('outline-style', 'none');
      await expect(dot).not.toHaveCSS('background-image', 'none');
      await expect(dot).not.toHaveCSS('box-shadow', 'none');
      const token =
        state === 'offline' ? '--mar-color-warning-text' : '--mar-control-color-success';
      const colors = await dot.evaluate((el, key) => {
        const style = getComputedStyle(el);
        return {
          base: style.backgroundColor,
          edge: style.boxShadow,
          expected: style.getPropertyValue(key).trim()
        };
      }, token);
      expect(resolvedColorToHex(colors.base)).toBe(colors.expected);
      const panel = await tree.evaluate((el) => getComputedStyle(el).backgroundColor);
      expect(colors.edge).toBe(`${panel} 0px 0px 0px 1.5px`);
      const row = tree.locator('.tree-node-row');
      await row.hover();
      const hover = await row.evaluate((el) => getComputedStyle(el).backgroundColor);
      await expect(dot).toHaveCSS('box-shadow', `${hover} 0px 0px 0px 1.5px`);
      await tree.locator('.tree-node').screenshot({ path: info.outputPath(`${state}.png`) });
    }
  });

  for (const width of [390, 1280]) {
    test(`Node and remote desktop icons keep distinct monitor semantics in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      const url = `${fixture.url}icon-system.html?remote-desktop-icons=1&theme=${theme}`;
      await page.goto(url);
      const tree = page.getByTestId('resource-tree');
      const node = tree.locator('.tree-node-icon [data-mar-icon="node"]');
      await expect(node.locator('rect')).toHaveCount(1);
      await expect(node.locator('path')).toHaveCount(1);
      await expect(node).toHaveCSS('width', '16px');
      await expect(tree.locator('.tree-node-icon .state-dot.ready')).toBeVisible();
      await tree.screenshot({ path: testInfo.outputPath('node-monitor.png') });

      await tree.locator('.tree-node').focus();
      await tree.locator('.node-tree-actions .tree-more-button').click();
      const remote = page.getByRole('menuitem', { name: 'Remote Desktop', exact: true });
      await expect(remote).toBeVisible();
      await expect(remote).not.toHaveAttribute('aria-disabled', 'true');
      const icon = remote.locator('[data-mar-icon="desktop"]');
      await expect(icon.locator('rect')).toHaveCount(1);
      await expect(icon.locator('path')).toHaveCount(2);
      const geometry = await icon.evaluate((svg) => {
        const frame = svg.querySelector('rect')!;
        const pointer = svg.querySelectorAll('path')[1]!;
        const f = frame.getBBox();
        const p = pointer.getBBox();
        const style = getComputedStyle(pointer);
        return {
          frame: [f.x, f.y, f.width, f.height],
          pointer: [p.x, p.y, p.width, p.height],
          frameStroke: Number.parseFloat(getComputedStyle(frame).strokeWidth),
          pointerStroke: Number.parseFloat(style.strokeWidth),
          stroke: style.stroke,
          color: getComputedStyle(svg).color
        };
      });
      const [fx, fy, fw, fh] = geometry.frame as [number, number, number, number];
      const [px, py, pw, ph] = geometry.pointer as [number, number, number, number];
      expect(geometry.pointerStroke).toBe(1);
      expect(geometry.pointerStroke).toBeLessThan(geometry.frameStroke);
      expect(geometry.stroke).toBe(geometry.color);
      const clearance = (geometry.frameStroke + geometry.pointerStroke) / 2;
      expect(px - fx).toBeGreaterThan(clearance);
      expect(py - fy).toBeGreaterThan(clearance);
      expect(fx + fw - px - pw).toBeGreaterThan(clearance);
      expect(fy + fh - py - ph).toBeGreaterThan(clearance);
      expect(px + pw / 2).toBeLessThan(fx + fw / 2);
      expect(py + ph / 2).toBeLessThan(fy + fh / 2);
      await remote
        .locator('..')
        .screenshot({ path: testInfo.outputPath('remote-desktop-menu.png') });

      await page.goto(`${url}&desktop-unavailable=1`);
      await tree.locator('.tree-node').focus();
      await tree.locator('.node-tree-actions .tree-more-button').click();
      await expect(remote).toHaveAttribute('aria-disabled', 'true');
      await expect(remote.locator('[data-mar-icon="desktop"]')).toBeVisible();
    });
  }
}
for (const theme of ['dark', 'light']) {
  for (const width of [390, 767, 768, 1280]) {
    test(`Resource tree density preserves navigation in ${theme} at ${width}px`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${fixture.url}icon-system.html?theme=${theme}`);
      const tree = page.getByTestId('resource-tree');
      const group = tree.locator('.workspace-group-toggle');
      const plain = tree.getByRole('button', { name: 'MyAgentRoam', exact: true });
      const grouped = tree.getByRole('button', { name: 'Service', exact: true });
      await group.click();
      await expect(grouped).toBeVisible();
      const expand = tree.locator('.node-expand-button');
      const hit = (await expand.boundingBox())!;
      expect(hit.width).toBeGreaterThanOrEqual(24);
      expect(hit.x + hit.width).toBeLessThanOrEqual(
        (await tree.locator('.tree-node').boundingBox())!.x
      );
      await expect(expand.locator('svg')).toHaveCSS('width', '12px');
      const rowHeight = 30;
      const rowMargin = width >= 768 ? '1px' : '2px';
      for (const row of [
        tree.locator('.tree-node-row'),
        tree.locator('.node-expand-button'),
        group,
        plain.locator('..'),
        grouped.locator('..')
      ]) {
        expect((await row.boundingBox())!.height).toBeCloseTo(rowHeight, 0);
      }
      await expect(plain.locator('..')).toHaveCSS('margin-top', rowMargin);
      await expect(plain.locator('..')).toHaveCSS('margin-bottom', rowMargin);
      if (width >= 768) await expect(plain).toHaveCSS('font-size', '13px');
      await expect(tree.locator('.tree-node-icon')).toHaveCSS('height', '16px');
      expect((await grouped.boundingBox())!.x - (await plain.boundingBox())!.x).toBeCloseTo(16, 0);
      const selected = plain.locator('..');
      const selection = await selected.evaluate(
        (element) => getComputedStyle(element).backgroundColor
      );
      await expect(selected).toHaveClass(/selected/u);
      expect(selection).not.toBe('rgba(0, 0, 0, 0)');
      await plain.hover();
      await expect(selected).toHaveCSS('background-color', selection);
      await page.keyboard.press('Tab');
      await plain.focus();
      await expect(plain).toBeFocused();
      await expect(plain).toHaveCSS('outline-style', 'solid');
      expect((await selected.boundingBox())!.height).toBeCloseTo(rowHeight, 0);
      await tree.screenshot({ path: testInfo.outputPath('workspace-tree-density.png') });
      await group.focus();
      await group.press('Enter');
      await expect(grouped).toBeHidden();
      await group.press('Enter');
      await expect(grouped).toBeVisible();
      const filter = tree.getByRole('textbox');
      await filter.fill('MyAgentRoam');
      await expect(group).toHaveCount(0);
      expect((await tree.locator('.tree-node-row').boundingBox())!.height).toBeCloseTo(
        rowHeight,
        0
      );
      await expect(plain).toBeVisible();
    });
  }
}
for (const theme of ['dark', 'light'])
  for (const mobile of [false, true]) {
    test(`Shared SVGs preserve component behavior in ${theme}, ${mobile ? 'mobile' : 'desktop'}`, async ({
      page
    }, testInfo) => {
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.setViewportSize({ width: mobile ? 390 : 1440, height: 1000 });
      await page.goto(`${fixture.url}icon-system.html?theme=${theme}&more-icons`);
      const tree = page.getByTestId('resource-tree');
      await expect(tree.locator('[data-mar-icon="node"]')).toBeVisible();
      await expect(tree.locator('[data-mar-icon="workspace"]')).toBeVisible();
      await expect(tree.locator('[data-mar-icon="folder"]')).toBeVisible();
      const folder = tree.locator('.workspace-group-toggle');
      await folder.click();
      await expect(folder.locator('[data-mar-icon="folder-open"]')).toBeVisible();
      const create = page.locator('.new-session-button');
      await expect(create.locator('[data-mar-icon="session-add"]')).toBeVisible();
      const { gap, centerOffset } = await create.evaluate((button) => {
        const icon = button.querySelector('[data-mar-icon="session-add"]')!.getBoundingClientRect();
        const label = button.querySelector('.mar-ui-button__label')!.getBoundingClientRect();
        return {
          gap: label.left - icon.right,
          centerOffset: label.top + label.height / 2 - (icon.top + icon.height / 2)
        };
      });
      expect(gap).toBeGreaterThanOrEqual(5);
      expect(centerOffset).toBeCloseTo(0, 0);
      await expect(create).toHaveCSS('border-top-width', '1px');
      await expect(create).toHaveCSS('height', mobile ? '32px' : '30px');
      await expect(create).toHaveCSS('justify-content', 'center');
      await expect(create.locator('[data-mar-icon="session-add"]')).toHaveCSS(
        'color',
        theme === 'dark' ? 'rgb(117, 183, 255)' : 'rgb(23, 78, 158)'
      );
      const layout = await create.evaluate((button) => {
        const row = button.parentElement!;
        const heading = row.parentElement!.querySelector('.session-heading')!;
        const more = heading.querySelector('.workspace-more-button')!.getBoundingClientRect();
        const branch = heading.querySelector('.workspace-branch-name')!;
        const rowBounds = row.getBoundingClientRect();
        const createBounds = button.getBoundingClientRect();
        return {
          left: createBounds.left - rowBounds.left,
          right: rowBounds.right - createBounds.right,
          moreRight: rowBounds.right - more.right,
          truncated: branch.scrollWidth > branch.clientWidth && branch.clientWidth > 0,
          gap:
            more.left -
            heading.querySelector('.session-heading-meta')!.getBoundingClientRect().right,
          expectedGap: parseFloat(getComputedStyle(heading).columnGap)
        };
      });
      expect(layout.left).toBeCloseTo(0, 0);
      expect(layout.right).toBeCloseTo(0, 0);
      expect(layout.moreRight).toBeCloseTo(0, 0);
      expect(layout.truncated).toBe(true);
      // Layout can round a fractional rem gap down to a subpixel boundary.
      expect(Math.max(0, layout.expectedGap - layout.gap)).toBeCloseTo(0, 1);
      expect(layout.gap).toBeGreaterThan(0);
      const [fill, foreground, border, hover, active] =
        theme === 'dark'
          ? (['#272d34', '#eaeaea', '#334354', '#30373e', '#3a4047'] as const)
          : (['#e8edf5', '#17243a', '#c7d5e8', '#dde3ec', '#d3d9e3'] as const);
      const expectCreateColors = async (background: string) => {
        const colors = await create.evaluate((button) => {
          const style = getComputedStyle(button);
          return [style.backgroundColor, style.color, style.borderTopColor];
        });
        expect(colors.map(resolvedColorToHex)).toEqual([background, foreground, border]);
      };
      await expect(create).not.toHaveClass(/\bmar-ui-button--primary\b/);
      await expectCreateColors(fill);
      const searchSurface = await page
        .locator('.session-search .mar-ui-input')
        .evaluate((input) => getComputedStyle(input).backgroundColor);
      expect(resolvedColorToHex(searchSurface)).not.toBe(fill);
      if (!mobile) {
        await create.hover();
        await expectCreateColors(hover);
        await page.mouse.down();
        try {
          await expectCreateColors(active);
        } finally {
          await page.mouse.move(0, 0);
          await page.mouse.up();
        }
        await page.keyboard.press('Tab');
        await create.focus();
        await expect(create).toHaveCSS('outline-style', 'solid');
        await create.blur();
      }
      await page
        .locator('.conversation-sidebar')
        .first()
        .screenshot({
          path: testInfo.outputPath(`session-create-${theme}-${mobile ? 'mobile' : 'desktop'}.png`),
          animations: 'disabled'
        });
      await create.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(create).toBeFocused();
      await expect(create).toHaveCSS('outline-style', 'solid');
      await create.press('Enter');
      await expect(page.getByTestId('created')).toHaveText('1');
      const more = page.locator('.workspace-more-button');
      await more.click();
      const menu = page.locator('.workspace-tool-menu:visible');
      await expect(menu.getByRole('menuitem', { name: 'Loaded skills' })).toBeVisible();
      for (const item of await menu.getByRole('menuitem').all()) {
        await expect(item).toHaveCSS('font-size', mobile ? '13px' : '12px');
      }
      await expect(menu).toBeVisible();
      await expect(menu).not.toHaveAttribute('data-point');
      await expect(menu).not.toHaveAttribute('data-arrow');
      await expect(menu).toHaveCSS('border-radius', mobile ? '16px' : '12px');
      await expect(menu).toHaveCSS('opacity', '1');
      const menuBounds = (await menu.boundingBox())!;
      const moreBounds = (await more.boundingBox())!;
      const top = Math.min(menuBounds.y, moreBounds.y);
      await page.screenshot({
        path: testInfo.outputPath('session-more-menu.png'),
        animations: 'disabled',
        clip: {
          x: menuBounds.x,
          y: top,
          width: menuBounds.width,
          height: Math.max(
            menuBounds.y + menuBounds.height - top,
            moreBounds.y + moreBounds.height - top
          )
        }
      });
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(more).toBeFocused();
      const search = page.locator('.session-search input');
      await search.fill('review');
      await search.press('Enter');
      await expect(page.getByTestId('searched')).toHaveText('review');
      await search.fill('');
      await search.press('Enter');
      await expect(page.getByTestId('searched')).toHaveText('refreshed');
      await expect(page.locator('.agent-markdown-code-copy [data-mar-icon="copy"]')).toHaveCount(1);
      const codeCopy = page.locator('.agent-markdown-code-copy');
      await codeCopy.hover();
      await expect(codeCopy).toHaveCSS('width', mobile ? '28px' : '24px');
      await expect(codeCopy).toHaveCSS('height', mobile ? '28px' : '24px');
      await codeCopy.locator('..').screenshot({
        path: testInfo.outputPath(
          `code-action-density-${theme}-${mobile ? 'mobile' : 'desktop'}.png`
        )
      });
      const quantity = page
        .locator('.mar-ui-input-number')
        .filter({ has: page.getByTestId('quantity') });
      await page.getByPlaceholder('Review date').click();
      const calendar = page.locator('.mar-ui-date-picker__popup:visible');
      await expect(calendar.locator('[data-mar-icon="chevrons-left"]')).toBeVisible();
      const month = calendar.locator('strong[aria-live="polite"]').first();
      const before = await month.innerText();
      const next = calendar.locator('button:has([data-mar-icon="chevron-right"])');
      await expect(next.locator('svg')).toBeVisible();
      await next.click();
      await expect(month).not.toHaveText(before);
      await expect(calendar.locator('[data-mar-icon="chevrons-right"]')).toBeVisible();
      await page.getByPlaceholder('Review date').press('Escape');
      await expect(quantity.getByRole('button', { name: 'Decrease' })).toBeDisabled();
      await quantity.locator('[data-mar-icon="plus"]').click();
      await expect(quantity.locator('input')).toHaveValue('2');
      await quantity.locator('[data-mar-icon="subtract"]').click();
      await expect(quantity.locator('input')).toHaveValue('1');
      await page
        .getByTestId('management')
        .getByRole('button', { name: 'View email templates', exact: true })
        .click();
      const dialog = page.getByRole('dialog', { name: 'Email templates', exact: true });
      await expect(dialog).toBeVisible();
      const close = dialog.locator('.mar-ui-dialog__close');
      await expect(close.locator('[data-mar-icon="close"]')).toBeVisible();
      await close.click();
      await expect(dialog).toHaveCount(0);
      const icon = tree.locator('[data-mar-icon="node"]');
      const geometry = await icon.evaluate((el) => ({
        width: el.getBoundingClientRect().width,
        stroke: getComputedStyle(el).stroke,
        color: getComputedStyle(el).color
      }));
      expect(geometry.width).toBeGreaterThanOrEqual(14);
      expect(geometry.width).toBeLessThanOrEqual(24);
      expect(geometry.stroke).toEqual(geometry.color);
      const check = page.locator('.icon-review-grid [data-mar-icon="check"]');
      await expect(check).toBeVisible();
      await expect(check).toHaveAttribute('stroke-width', '1.75');
      const checkBounds = await check.locator('path').evaluate((path) => {
        const bounds = (path as SVGPathElement).getBBox();
        return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
      });
      // The check should fill its canvas without thicker strokes or clipped endpoints.
      expect(checkBounds.width).toBeGreaterThanOrEqual(16);
      expect(checkBounds.height).toBeGreaterThanOrEqual(11);
      expect(checkBounds.x).toBeGreaterThanOrEqual(1);
      expect(checkBounds.y).toBeGreaterThanOrEqual(1);
      expect(checkBounds.x + checkBounds.width).toBeLessThanOrEqual(23);
      expect(checkBounds.y + checkBounds.height).toBeLessThanOrEqual(23);
      const reasoning = page.locator('.icon-review-grid [data-mar-icon="reasoning"]');
      await expect(reasoning).toBeVisible();
      await expect(reasoning).toHaveCSS('animation-name', 'none');
      await expect(reasoning).toHaveAttribute('fill', 'none');
      const stars = await reasoning.locator('path').evaluateAll((paths) =>
        paths.map((path) => {
          const bounds = (path as SVGPathElement).getBBox();
          return { width: bounds.width, height: bounds.height };
        })
      );
      expect(stars).toHaveLength(2);
      expect(stars[0]!.width).toBeGreaterThan(stars[1]!.width);
      expect(stars[0]!.height).toBeGreaterThan(stars[1]!.height);
      const administration = page.locator('.icon-review-grid [data-mar-icon="administration"]');
      await expect(administration).toBeVisible();
      await expect(administration).toHaveAttribute('fill', 'none');
      const controls = await administration.locator('circle').evaluateAll((circles) =>
        circles.map((circle) => ({
          x: (circle as SVGCircleElement).cx.baseVal.value,
          y: (circle as SVGCircleElement).cy.baseVal.value
        }))
      );
      expect(controls).toHaveLength(2);
      expect(controls[0]!.x).toBeLessThan(controls[1]!.x);
      expect(controls[0]!.y).toBeLessThan(controls[1]!.y);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(page.locator('.icon-review-grid [data-mar-icon="loading-action"]')).toHaveCSS(
        'animation-name',
        'none'
      );
      expect(errors).toEqual([]);
      await page.screenshot({
        path: testInfo.outputPath(`icons-${theme}-${mobile ? 'mobile' : 'desktop'}.png`),
        fullPage: true
      });
    });
  }
