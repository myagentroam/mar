import { devices, expect, type Locator, test } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/visual-alignment.html', {
    protocolSource: true
  });
});
test.afterAll(async () => {
  await fixture?.close();
});

test('Composer status fades without delaying controls or keeping an obsolete status live', async ({
  page
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(fixture.url + 'visual-alignment.html?composer-widths');
  const composer = page.getByTestId('width-composer-0');
  const toggle = page.locator('#toggle-submitting');
  const badge = composer.locator('.composer-working');
  const height = () =>
    composer.locator('.composer').evaluate((el) => el.getBoundingClientRect().height);
  const idle = await height();
  await toggle.click();
  await expect(composer.getByRole('status')).toBeVisible();
  await expect(badge).toHaveCSS('opacity', '1');
  await badge.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((a) => a.finished));
  });
  const running = await height();
  expect(running).toBeGreaterThan(idle);
  const leave = await toggle.evaluate(async (el) => {
    (el as HTMLButtonElement).click();
    await new Promise(requestAnimationFrame);
    const outgoing = document.querySelector('.composer-working');
    return [
      outgoing?.getAttribute('aria-hidden'),
      !!document.querySelector('.composer-shell.has-working')
    ];
  });
  expect(leave).toEqual(['true', false]);
  // The v-show leave must not start a second leave when the badge unmounts.
  await expect(badge).toBeHidden();
  expect(await badge.count()).toBe(0);
  expect(await height()).toBe(idle);
  await toggle.click();
  await expect.poll(height).toBe(running);
  const reversed = await toggle.evaluate(async (el) => {
    const click = () => (el as HTMLButtonElement).click();
    const frame = () => new Promise(requestAnimationFrame);
    const badge = document.querySelector('.composer-working')!;
    click();
    await frame();
    await frame();
    await frame();
    const transitions = badge.getAnimations();
    for (const animation of transitions) {
      animation.pause();
      animation.currentTime = Number(animation.effect!.getTiming().duration) / 2;
    }
    const opacity = Number(getComputedStyle(badge).opacity);
    click();
    await Promise.resolve();
    return {
      retained: badge.isConnected,
      opacity,
      resumed: Number(getComputedStyle(badge).opacity)
    };
  });
  expect(reversed.retained).toBe(true);
  expect(reversed.opacity).toBeGreaterThan(0);
  expect(reversed.opacity).toBeLessThan(1);
  expect(reversed.resumed).toBeCloseTo(reversed.opacity, 2);
  await expect(composer.getByRole('status')).toBeVisible();
  await expect.poll(height).toBe(running);
  await toggle.click();
  await expect(badge).toHaveCount(0);
  expect(await height()).toBe(idle);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await toggle.click();
  await expect(badge).toHaveCSS('opacity', '1');
  await toggle.click();
  await expect(badge).toHaveCount(0);
});

test('Composer keyboard hint follows each container without hiding sending or controls', async ({
  page,
  browser
}) => {
  for (const locale of ['en-US', 'zh-CN']) {
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(
      `${fixture.url}visual-alignment.html?composer-widths&select-states&model-options&interrupt&locale=${locale}`
    );
    const wide = page.getByTestId('width-composer-0');
    const narrow = page.getByTestId('width-composer-1');
    await expect(wide.locator('.composer-keyboard-hint')).toBeVisible();
    await expect(wide.locator('.composer-keyboard-hint')).toContainText(
      locale === 'en-US' ? 'Enter to send' : 'Enter 发送'
    );
    await expect(narrow.locator('.composer-keyboard-hint')).toBeHidden();
    await wide.evaluate((el) => {
      (el as HTMLElement).style.width = '420px';
    });
    await expect(wide.locator('.composer-keyboard-hint')).toBeHidden();
    for (const width of [680, 740, 780, 840, 860, 900]) {
      await wide.evaluate((el, width) => {
        (el as HTMLElement).style.width = `${width}px`;
      }, width);
      if (width <= 680) await expect(wide.locator('.composer-keyboard-hint')).toBeHidden();
      else await expect(wide.locator('.composer-keyboard-hint')).toBeVisible();
      const controls = await wide.locator('.composer-toolbar').evaluate((el) => {
        const bounds = el.getBoundingClientRect();
        const stop = el.querySelector('.composer-stop-button')!.getBoundingClientRect();
        const send = el.querySelector('.composer-send-button')!.getBoundingClientRect();
        return {
          centerDifference: Math.abs(stop.top + stop.height / 2 - send.top - send.height / 2),
          contained: stop.left >= bounds.left && send.right <= bounds.right,
          ordered: stop.right <= send.left
        };
      });
      expect(controls.centerDifference).toBeLessThan(1);
      expect(controls.contained && controls.ordered).toBe(true);
    }
    await wide.evaluate((el) => {
      (el as HTMLElement).style.width = '1100px';
    });
    await expect(wide.locator('.composer-keyboard-hint')).toBeVisible();
    expect(
      await wide.locator('.composer-toolbar').evaluate((el) => {
        const hint = el.querySelector('.composer-keyboard-hint')!.getBoundingClientRect();
        return [
          ...el.querySelectorAll(
            '.composer-configuration, .composer-send-button, .composer-stop-button'
          )
        ].every((item) => {
          const rect = item.getBoundingClientRect();
          return (
            hint.right <= rect.left ||
            rect.right <= hint.left ||
            hint.bottom <= rect.top ||
            rect.bottom <= hint.top
          );
        });
      })
    ).toBe(true);
    await wide.screenshot({ path: test.info().outputPath(`composer-wide-${locale}.png`) });
    await wide.evaluate((el) => {
      (el as HTMLElement).style.width = '680px';
    });
    await expect(wide.locator('.composer-keyboard-hint')).toBeHidden();
    await wide.screenshot({ path: test.info().outputPath(`composer-narrow-${locale}.png`) });
    await page.locator('#toggle-input-content').click();
    await expect(wide.locator('.composer-send-button')).toHaveCount(0);
    await expect(wide.locator('.composer-stop-button')).toBeVisible();
    await expect(wide.locator('.composer-keyboard-hint')).toBeHidden();
    await page.locator('#toggle-input-content').click();
    await expect(wide.locator('.composer-send-button')).toBeVisible();
    await expect(wide.locator('.composer-keyboard-hint')).toBeHidden();
    await page.locator('#toggle-submitting').click();
    for (const composer of [wide, narrow]) {
      await expect(composer.getByRole('status')).toBeVisible();
      await expect(composer.locator('.composer-toolbar').getByRole('status')).toHaveCount(0);
      await expect(composer.locator('.composer-send-button')).toHaveAttribute('aria-busy', 'true');
      await expect(composer.locator('.composer-send-button')).toBeVisible();
      await expect(composer.locator('.composer-stop-button')).toBeVisible();
      expect(
        await composer.locator('.composer-toolbar').evaluate((el) => {
          const bounds = el.getBoundingClientRect();
          return [...el.querySelectorAll('.composer-send-button, .composer-stop-button')].every(
            (button) => {
              const rect = button.getBoundingClientRect();
              return rect.left >= bounds.left && rect.right <= bounds.right;
            }
          );
        })
      ).toBe(true);
    }
    const context = await browser.newContext({ ...devices['iPhone 13'] });
    try {
      const mobilePage = await context.newPage();
      await mobilePage.goto(
        `${fixture.url}visual-alignment.html?composer-widths&select-states&model-options&interrupt&mobile=1&locale=${locale}`
      );
      const mobile = mobilePage.getByTestId('width-composer-0');
      await expect(mobile.locator('.composer-keyboard-hint')).toHaveCount(0);
      await mobilePage.locator('#toggle-submitting').click();
      await expect(mobile.getByRole('status')).not.toBeEmpty();
      await expect(mobile.locator('.composer-send-button')).toBeVisible();
      await expect(mobile.locator('.composer-send-button')).toHaveAttribute('aria-busy', 'true');
      await expect(mobile.locator('.composer-stop-button')).toBeVisible();
      expect(
        await mobile.locator('.composer-toolbar').evaluate((el) => {
          const bounds = el.getBoundingClientRect();
          return [...el.querySelectorAll('.composer-send-button, .composer-stop-button')].every(
            (button) => {
              const rect = button.getBoundingClientRect();
              return rect.left >= bounds.left && rect.right <= bounds.right;
            }
          );
        })
      ).toBe(true);
    } finally {
      await context.close();
    }
  }
});

test('Composer idle keyboard hint fits below the former width threshold', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  for (const locale of ['en-US', 'zh-CN']) {
    await page.goto(
      `${fixture.url}visual-alignment.html?composer-widths&select-states&model-options&locale=${locale}`
    );
    const composer = page.getByTestId('width-composer-0');
    const hint = composer.locator('.composer-keyboard-hint');
    await expect(hint).toContainText(locale === 'en-US' ? 'Enter to send' : 'Enter 发送');
    await expect(composer.locator('.composer-stop-button')).toHaveCount(0);
    for (const width of [860, 900]) {
      await composer.evaluate((el, width) => {
        (el as HTMLElement).style.width = `${width}px`;
      }, width);
      await expect(hint).toBeVisible();
      expect(
        await composer.locator('.composer-toolbar').evaluate((el) => {
          const hint = el.querySelector('.composer-keyboard-hint')!.getBoundingClientRect();
          const configuration = el.querySelector('.composer-configuration')!;
          const send = el.querySelector('.composer-send-button')!.getBoundingClientRect();
          return (
            [configuration, ...configuration.children].every((control) => {
              const rect = control.getBoundingClientRect();
              return (
                rect.right <= hint.left &&
                Math.abs(rect.top + rect.height / 2 - send.top - send.height / 2) < 1
              );
            }) &&
            hint.right <= send.left &&
            send.right <= el.getBoundingClientRect().right
          );
        })
      ).toBe(true);
    }
    await composer.screenshot({ path: test.info().outputPath(`composer-idle-${locale}.png`) });
    const toolbar = composer.locator('.composer-toolbar');
    for (const width of [680, 681]) {
      await toolbar.evaluate((el, width) => {
        const style = (el as HTMLElement).style;
        style.boxSizing = 'content-box';
        style.width = `${width}px`;
      }, width);
      if (width === 680) await expect(hint).toBeHidden();
      else await expect(hint).toBeVisible();
    }
    await toolbar.evaluate((el) => {
      const style = (el as HTMLElement).style;
      style.removeProperty('width');
      style.removeProperty('box-sizing');
    });
    await page.locator('#toggle-input-content').click();
    await expect(composer.locator('.composer-send-button')).toBeDisabled();
    await expect(hint).toBeVisible();
    await composer.evaluate((el) => {
      (el as HTMLElement).style.width = '680px';
    });
    await expect(hint).toBeHidden();
  }
});

test('Status tags do not zoom during entry or exit', async ({ page }) => {
  await page.goto(`${fixture.url}visual-alignment.html?resource-details=1`);
  const tag = page.locator('.node-details-dialog .mar-ui-tag').first();
  await expect(tag).toBeVisible();
  const result = await tag.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      transition: style.transitionDuration,
      opacity: style.opacity,
      transform: style.transform
    };
  });
  expect(result).toEqual({ transition: '0s', opacity: '1', transform: 'none' });
});

test('Node detail actions stay above Close and capability refresh stays within its section', async ({
  page
}) => {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${fixture.url}visual-alignment.html?resource-details=1`);
    const dialog = page.locator('.node-details-dialog');
    await expect(dialog).toBeVisible();
    const usages = dialog.getByRole('button', { name: 'Usage', exact: true });
    await expect(usages).toHaveCount(2);
    for (const action of await usages.all())
      await expect(action.locator('[data-mar-icon="refresh"]')).toBeVisible();
    const usage = usages.first();
    await usage.scrollIntoViewIfNeeded();
    const colors = await usage.evaluate((element) => {
      const probe = document.createElement('span');
      element.append(probe);
      probe.style.color = 'var(--mar-text-secondary)';
      const normal = getComputedStyle(probe).color;
      probe.style.color = 'var(--mar-text-primary)';
      const hover = getComputedStyle(probe).color;
      probe.remove();
      return { normal, hover };
    });
    await page.mouse.move(0, 0);
    await expect(usage).toHaveCSS('color', colors.normal);
    await usage.hover();
    await expect(usage).toHaveCSS('color', colors.hover);
    await expect(usage).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const refresh = dialog.getByRole('button', { name: 'Refresh capabilities', exact: true });
    await refresh.scrollIntoViewIfNeeded();
    await refresh.hover();
    await expect(refresh).toHaveCSS('color', colors.hover);
    const runtime = dialog.locator('.runtime-environment');
    const section = (await runtime.boundingBox())!;
    const action = (await refresh.boundingBox())!;
    expect(action.x).toBeGreaterThanOrEqual(section.x);
    expect(action.x + action.width).toBeLessThanOrEqual(section.x + section.width + 1);
    expect(action.y).toBeGreaterThanOrEqual(section.y);
    expect(action.y).toBeLessThan(section.y + 32);
    await refresh.click();
    await expect(page.getByTestId('capability-refresh-count')).toHaveText('1');
    const footer = dialog.locator('.mar-ui-dialog__footer');
    const close = footer.getByRole('button', { name: 'Close', exact: true });
    const upgrade = footer.locator('.node-detail-actions button');
    await upgrade.click();
    await expect(upgrade).toHaveText('Cancel upgrade');
    await close.scrollIntoViewIfNeeded();
    const upgradeBox = (await upgrade.boundingBox())!;
    const closeBox = (await close.boundingBox())!;
    expect(upgradeBox.y + upgradeBox.height).toBeLessThan(closeBox.y);
    await upgrade.click();
    await expect(upgrade).not.toHaveText('Cancel upgrade');
    await close.click();
    await expect(dialog).toHaveCount(0);
  }
});

test('Shared tooltip retains keyboard ownership after a cancelled pointer handoff', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1`);
  await page.clock.install();
  const first = page.locator('[data-row="1"]');
  const second = page.locator('[data-row="2"]');
  const hint = page.locator('.mar-tooltip:visible');
  await first.focus();
  await first.hover();
  await page.clock.fastForward(500);
  await expect(hint).toHaveText('Original 1');
  const firstBox = (await first.boundingBox())!;
  const secondBox = (await second.boundingBox())!;
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.mouse.move(secondBox.x + secondBox.width / 2, secondBox.y + secondBox.height / 2);
  await page.mouse.move(firstBox.x + firstBox.width / 2, firstBox.y + firstBox.height / 2);
  await page.mouse.move(0, 0);
  await page.clock.runFor(500);
  await expect(hint).toHaveText('Original 1');
  await expect(first).toBeFocused();
  await first.blur();
  await page.clock.runFor(150);
  await expect(hint).toHaveCount(0);
});

test('Shared tooltip retains keyboard ownership when a transient hover leaves into blank space', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1`);
  await page.clock.install();
  const first = page.locator('[data-row="1"]');
  const second = page.locator('[data-row="2"]');
  const hint = page.locator('.mar-tooltip:visible');
  await first.focus();
  await first.hover();
  await page.clock.fastForward(500);
  await expect(hint).toHaveText('Original 1');
  const secondBox = (await second.boundingBox())!;
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.mouse.move(secondBox.x + secondBox.width / 2, secondBox.y + secondBox.height / 2);
  await page.clock.runFor(50);
  await expect(hint).toHaveText('Original 1');
  await page.mouse.move(0, 0);
  await page.clock.runFor(500);
  await expect(first).toBeFocused();
  await expect(hint).toHaveText('Original 1');
  await expect(first).toHaveAccessibleDescription('Existing description Original 1');
  await expect(second).toHaveAttribute('aria-describedby', 'existing-description');
  await first.blur();
  await page.clock.runFor(150);
  await expect(hint).toHaveCount(0);
  await expect(first).toHaveAttribute('aria-describedby', 'existing-description');
});

for (const theme of ['daylight', 'dark']) {
  test(`Node details groups desktop and commands in Tool Environment in ${theme}`, async ({
    page
  }) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 1024 });
      for (const locale of ['en-US', 'zh-CN']) {
        await page.goto(
          `${fixture.url}visual-alignment.html?resource-details=1&theme=${theme}&locale=${locale}&computer-unavailable=1`
        );
        const dialog = page.locator('.node-details-dialog');
        const runtime = dialog.locator('.runtime-environment');
        await expect(
          dialog.getByText(locale === 'en-US' ? 'Desktop Session' : '桌面会话', { exact: true })
        ).toHaveCount(1);
        await expect(
          runtime.getByText(locale === 'en-US' ? 'Desktop Session' : '桌面会话', { exact: true })
        ).toBeVisible();
        await expect(
          runtime
            .locator('.runtime-desktop-session')
            .getByText(locale === 'en-US' ? 'Available' : '可用', { exact: true })
        ).toBeVisible();
        await expect(runtime.locator('.runtime-command-row code')).toHaveText([
          'git',
          'npx',
          'python',
          'pip'
        ]);
        await expect(runtime).not.toContainText(/GUI|Computer Use/);
        const toggle = dialog.getByRole('switch', { name: 'Computer Use', exact: true });
        await expect(toggle).toBeChecked();
        // The switch has no visible status, even when an older Node reports a failure.
        const setting = toggle.locator('xpath=ancestor::dd');
        await expect(setting).toHaveText('');
        const overflow = await setting.evaluate((cell) => cell.scrollWidth - cell.clientWidth);
        expect(overflow).toBeLessThanOrEqual(1);
        if (width === 1280 && locale === 'zh-CN') {
          await page.goto(
            `${fixture.url}visual-alignment.html?resource-details=1&theme=${theme}&locale=${locale}`
          );
          await expect(toggle).toBeChecked();
          await expect(setting).toHaveText('');
          await dialog.screenshot({
            path: test.info().outputPath(`node-details-${theme}-zh-CN.png`),
            animations: 'disabled'
          });
        }
        await toggle.click();
        await expect(toggle).not.toBeChecked();
        await expect(setting).toHaveText('');
        await toggle.click();
        await expect(toggle).toBeChecked();
      }
    }
    await page.goto(
      `${fixture.url}visual-alignment.html?resource-details=1&theme=${theme}&locale=zh-CN&node-offline=1`
    );
    await expect(page.locator('.runtime-desktop-session')).toHaveText('桌面会话未确认');
    await expect(page.getByRole('switch', { name: 'Computer Use', exact: true })).toBeDisabled();
  });
}

test('Shared tooltip keeps one active instance for thousands of targets and preserves ARIA', async ({
  page
}) => {
  const warnings: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'warning' || message.type() === 'error') warnings.push(message.text());
  });
  await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1`);
  const first = page.locator('[data-row="1"]');
  const second = page.locator('[data-row="2"]');
  const hint = page.locator('.mar-tooltip:visible');
  await expect(page.locator('[data-row]')).toHaveCount(1000);
  await expect(page.getByTestId('tooltip-created')).toHaveText('0');
  await page.getByTestId('grow').click();
  await expect(page.locator('[data-row]')).toHaveCount(2000);
  await expect(page.getByTestId('tooltip-created')).toHaveText('0');
  await first.locator('span').hover();
  await expect(hint).toHaveText('Original 1');
  await expect(page.getByTestId('tooltip-live')).toHaveText('1');
  await expect(first).toHaveAccessibleDescription('Existing description Original 1');
  await expect(first).toHaveAttribute('aria-haspopup', 'menu');
  await expect(first).toHaveAttribute('aria-expanded', 'false');
  await second.hover();
  await expect(hint).toHaveText('Original 2');
  await expect(hint).toHaveCount(1);
  await expect(first).toHaveAttribute('aria-describedby', 'existing-description');
  await second.focus();
  await second.press('Escape');
  await expect(hint).toHaveCount(0);
  await expect(second).toBeFocused();
  await expect(second).toHaveAttribute('aria-describedby', 'existing-description');
  await expect(page.getByTestId('tooltip-live')).toHaveText('0');
  expect(warnings).toEqual([]);
});

for (const theme of ['daylight', 'dark']) {
  test(`Shared tooltip suppresses mouse-click focus and resumes deliberate hover and keyboard focus in ${theme}`, async ({
    page
  }) => {
    await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1&theme=${theme}`);
    await page.clock.install();
    const first = page.locator('[data-row="1"]');
    const second = page.locator('[data-row="2"]');
    const hint = page.locator('.mar-tooltip:visible');
    await first.hover();
    await page.clock.fastForward(500);
    await expect(hint).toHaveText('Original 1');
    await first.click();
    await expect(first).toBeFocused();
    await page.clock.fastForward(1000);
    await expect(hint).toHaveCount(0);

    await page.mouse.move(0, 0);
    await first.hover();
    await page.clock.fastForward(500);
    await expect(hint).toHaveText('Original 1');
    await page.mouse.move(0, 0);
    await page.clock.fastForward(500);
    await expect(hint).toHaveCount(0);
    await expect(first).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(second).toBeFocused();
    await page.clock.fastForward(500);
    await expect(hint).toHaveText('Original 2');
  });

  test(`Shared tooltip reuses the visible popper during a settled target handoff in ${theme}`, async ({
    page
  }, testInfo) => {
    await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1&theme=${theme}`);
    await page.clock.install();
    const first = page.locator('[data-row="1"]');
    const second = page.locator('[data-row="2"]');
    const hint = page.locator('.mar-tooltip:visible');
    await first.hover();
    await page.clock.fastForward(500);
    await expect(hint).toHaveText('Original 1');
    const before = await hint.evaluate((element: HTMLElement) => {
      element.dataset.handoffInstance = 'original';
      return element.getBoundingClientRect().y;
    });
    const box = (await second.boundingBox())!;
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await expect(hint).toHaveText('Original 1');
    await page.clock.runFor(150);
    await expect(hint).toHaveText('Original 2');
    await expect(hint).toHaveAttribute('data-handoff-instance', 'original');
    await expect(page.getByTestId('tooltip-created')).toHaveText('1');
    await expect(first).toHaveAttribute('aria-describedby', 'existing-description');
    await expect(second).toHaveAccessibleDescription('Existing description Original 2');
    const after = (await hint.boundingBox())!.y;
    expect(Math.abs(after - before - box.height)).toBeLessThan(2);
    await page.clock.resume();
    await page.screenshot({ path: testInfo.outputPath(`tooltip-handoff-${theme}.png`) });
  });
}

test('Shared tooltip lets Escape reach the target and local bubble handlers without reaching business shortcuts', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1`);
  const target = page.locator('[data-row="1"]');
  await target.focus();
  await expect(page.locator('.mar-tooltip:visible')).toHaveText('Original 1');
  await target.evaluate((element) => {
    const trace: string[] = [];
    const record = (phase: string) => (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      trace.push(phase);
      document.documentElement.dataset['escapeTrace'] = JSON.stringify(trace);
    };
    document.addEventListener('keydown', record('capture'), true);
    element.addEventListener('keydown', (event) => {
      if ((event as KeyboardEvent).key !== 'Escape') return;
      // The description is removed synchronously, before the control receives the key.
      trace.push(
        element.getAttribute('aria-describedby') === 'existing-description' ? 'target' : 'stale'
      );
    });
    document.body.addEventListener('keydown', record('local bubble'));
    document.addEventListener('keydown', record('business shortcut'));
  });
  await target.press('Escape');
  await expect(page.locator('.mar-tooltip:visible')).toHaveCount(0);
  await expect(target).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute(
    'data-escape-trace',
    JSON.stringify(['capture', 'target', 'local bubble'])
  );
});

test('Shared tooltip dismisses an unrelated hovered hint without stopping the focused run', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1`);
  const composer = page.getByRole('textbox', { name: 'Running composer', exact: true });
  await composer.focus();
  await page.getByRole('button', { name: 'Run action hint', exact: true }).hover();
  await expect(page.locator('.mar-tooltip:visible')).toHaveText('Run action details');
  await composer.press('Escape');
  await expect(page.locator('.mar-tooltip:visible')).toHaveCount(0);
  await expect(composer).toBeFocused();
  await expect(page.getByTestId('run-stops')).toHaveText('0');
  await composer.press('Escape');
  await expect(page.getByTestId('run-stops')).toHaveText('1');
});

test('Shared tooltip preserves inline cancellation and native select Escape inside a dialog', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1`);
  await page.getByTestId('open-escape-dialog').press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Escape ownership', exact: true });
  const input = dialog.getByRole('textbox', { name: 'Inline edit', exact: true });
  const hint = page.locator('.mar-tooltip:visible');
  await input.focus();
  await expect(hint).toHaveText('Cancel editing with Escape');
  await input.press('Escape');
  await expect(dialog.getByTestId('edit-cancelled')).toBeVisible();
  await expect(hint).toHaveCount(0);
  await expect(dialog).toBeVisible();

  const select = dialog.getByRole('combobox', { name: 'Escape select', exact: true });
  await dialog.getByRole('button', { name: 'Close this dialog' }).focus();
  await select.focus();
  await expect(hint).toHaveText('Select details');
  await select.press('Enter');
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(hint).toHaveText('Select details');
  await select.press('Escape');
  await expect(page.getByRole('listbox')).not.toBeVisible();
  await expect(hint).toHaveCount(0);
  await expect(select).toBeFocused();
  await expect(dialog).toBeVisible();
});

test('Shared tooltip leaves nested native menu dismissal with its current overlay owner', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1`);
  await page.getByTestId('open-escape-dialog').press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Escape ownership', exact: true });
  const trigger = dialog.getByRole('button', { name: 'Escape menu', exact: true });
  await trigger.press('Enter');
  const label = 'Menu action with a long label for overflow';
  const item = page.getByRole('menuitem', { name: label, exact: true });
  await expect(page.locator('.mar-tooltip:visible')).toHaveText(label);
  await item.press('Escape');
  await expect(page.getByRole('menu')).not.toBeVisible();
  await expect(page.locator('.mar-tooltip:visible')).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(trigger).toBeFocused();
  await expect(page.getByTestId('menu-actions')).toHaveText('0');
  await trigger.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('Escape returns to the mobile sidebar trigger without turning a click into keyboard navigation', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1`);
  const open = page.getByTestId('open-mobile-sidebar');
  const sidebar = page.getByRole('complementary', { name: 'Mobile sidebar' });
  await open.click();
  await expect(sidebar).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sidebar).toBeHidden();
  await expect(open).toBeFocused();
  await expect(open).toHaveCSS('outline-style', 'none');
  await open.click();
  await expect(sidebar).toBeFocused();
  await expect(sidebar).toHaveCSS('outline-style', 'none');
  await page.keyboard.press('Tab');
  await expect(sidebar.getByRole('button')).toHaveCSS('outline-style', 'solid');
});

test('Shared tooltip closes a mobile sidebar menu before the sidebar itself', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1`);
  const openSidebar = page.getByTestId('open-mobile-sidebar');
  await openSidebar.press('Enter');
  const sidebar = page.getByRole('complementary', { name: 'Mobile sidebar', exact: true });
  const trigger = sidebar.getByRole('button', { name: 'Mobile sidebar menu', exact: true });
  await trigger.press('Enter');
  const label = 'Mobile menu action with a long label for overflow';
  const item = page.getByRole('menuitem', { name: label, exact: true });
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(page.locator('.mar-tooltip:visible')).toHaveText(label);
  // Unlike a Dialog, this surface uses the product's window-level nonmodal closer.
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await item.press('Escape');
  await expect(page.getByRole('menu')).not.toBeVisible();
  await expect(page.locator('.mar-tooltip:visible')).toHaveCount(0);
  await expect(sidebar).toBeVisible();
  await expect(trigger).toBeFocused();
  await expect(page.getByTestId('menu-actions')).toHaveText('0');
  await expect(page.getByTestId('run-stops')).toHaveText('0');
  await trigger.press('Escape');
  await expect(sidebar).toHaveCount(0);
  await expect(openSidebar).toBeFocused();
  await expect(page.getByTestId('run-stops')).toHaveText('0');
});

test('Shared tooltip does not pass Escape from an expanded trigger into its containing dialog', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1`);
  await page.getByTestId('open-escape-dialog').click();
  const dialog = page.getByRole('dialog', { name: 'Escape ownership', exact: true });
  const trigger = dialog.getByRole('button', { name: 'Escape menu', exact: true });
  await trigger.click();
  const label = 'Menu action with a long label for overflow';
  await page.getByRole('menuitem', { name: label, exact: true }).hover();
  await trigger.focus();
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(trigger).toBeFocused();
  await expect(page.locator('.mar-tooltip:visible')).toHaveText(label);
  await trigger.press('Escape');
  // The focused trigger is outside the menu's native focus layer. ARIA expansion
  // alone must not grant it document-level Escape ownership over the outer dialog.
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(page.locator('.mar-tooltip:visible')).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(trigger).toBeFocused();
  await expect(page.getByTestId('menu-actions')).toHaveText('0');
});

test('Shared tooltip cancels stale targets and follows content, hidden, removed and scrolling state', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1`);
  const first = page.locator('[data-row="1"]');
  const second = page.locator('[data-row="2"]');
  const hint = page.locator('.mar-tooltip:visible');
  await first.hover();
  await second.hover();
  await expect(hint).toHaveText('Original 2');
  await page.getByTestId('rename').evaluate((button: HTMLButtonElement) => button.click());
  await expect(hint).toHaveText('Updated 2');
  await page.getByTestId('disable').evaluate((button: HTMLButtonElement) => button.click());
  await expect(hint).toHaveCount(0);
  await expect(second).toHaveAttribute('aria-describedby', 'existing-description');
  await page.getByTestId('disable').press('Enter');
  await first.focus();
  await expect(hint).toHaveText('Updated 1');
  await page.getByTestId('hide').evaluate((button: HTMLButtonElement) => button.click());
  await expect(hint).toHaveCount(0);
  await page.getByTestId('hide').click();
  await first.hover();
  await expect(hint).toHaveText('Updated 1');
  await page.getByTestId('tooltip-list').evaluate((list) => {
    list.scrollTop = 80;
  });
  await expect(hint).toHaveCount(0);
  await page.locator('[data-row="5"]').hover();
  await expect(hint).toHaveText('Updated 5');
  await page.getByTestId('remove').evaluate((button: HTMLButtonElement) => button.click());
  await expect(hint).toHaveCount(0);
  await expect(page.getByTestId('tooltip-live')).toHaveText('0');
});

test('Markdown copy hints share the tooltip host across content replacement and unmount', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1&locale=en-US`);
  const copy = page.getByRole('button', { name: 'Copy code', exact: true });
  const hint = page.locator('.mar-tooltip:visible');
  await expect(copy).not.toHaveAttribute('title');
  await copy.hover();
  await expect(hint).toHaveText('Copy code');
  await expect(hint).toHaveAttribute('data-arrow');
  await copy.focus();
  await copy.press('Escape');
  await expect(hint).toHaveCount(0);
  await expect(copy).toBeFocused();
  await copy.blur();
  await page.mouse.move(0, 0);
  await copy.focus();
  await expect(hint).toHaveText('Copy code');
  await page.getByTestId('rename').evaluate((button: HTMLButtonElement) => button.click());
  await expect(hint).toHaveCount(0);
  await expect(page.locator('.agent-markdown pre')).toHaveText('Updated\n');
  await copy.focus();
  await expect(hint).toHaveText('Copy code');
  await expect(copy).not.toHaveAttribute('title');
  await page.getByTestId('remove').evaluate((button: HTMLButtonElement) => button.click());
  await expect(copy).toHaveCount(0);
  await expect(hint).toHaveCount(0);
});

async function expectHintChrome(hint: Locator) {
  await hint.page().evaluate(() => {
    document.documentElement.style.setProperty('--mar-control-bg-color-overlay', '#25364940');
    document.documentElement.style.setProperty('--mar-overlay-border', '#7689a1');
  });
  await expect(hint).toHaveAttribute('data-arrow', '');
  await expect(hint).toHaveCSS('border-radius', '8px');
  await expect(hint).toHaveCSS('padding', '0px');
  await expect(hint.locator('.mar-ui-popup__content')).toHaveCSS('padding', '6px 10px');
  const colors = await hint.evaluate((element) =>
    [getComputedStyle(element), getComputedStyle(element, '::before')].map((style) => [
      style.backgroundColor,
      style.borderTopColor
    ])
  );
  for (const pair of colors) expect(pair.map(resolvedColorToHex)).toEqual(['#253649', '#7689a1']);
}

test('Table overflow hints share the theme without template-ref warnings', async ({ page }) => {
  const warnings: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'warning') warnings.push(message.text());
  });
  await page.goto(`${fixture.url}visual-alignment.html`);
  await page.getByRole('cell', { name: /^A complete long table cell description/ }).hover();
  await expect(page.locator('.mar-ui-table__hint:visible')).toContainText(
    'A complete long table cell description'
  );
  const hint = page.locator('.mar-ui-table__hint:visible');
  await expectHintChrome(hint);
  await expect(hint).toHaveCSS('pointer-events', 'auto');
  await hint.hover();
  await expect(hint).toBeVisible();
  await hint.click({ clickCount: 3, position: { x: 24, y: 12 } });
  expect(await page.evaluate(() => window.getSelection()?.toString())).toContain(
    'A complete long table cell description'
  );
  expect(warnings.filter((message) => /ref owner|Missing ref|unmounted/i.test(message))).toEqual(
    []
  );
});

test('Unified hints preserve keyboard actions, details and disabled semantics', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html`);
  const compact = page.locator('.composer-context-button');
  await page.evaluate(() =>
    document.documentElement.style.setProperty('--mar-radius-control', '7px')
  );
  await expect(compact).toHaveCSS('border-radius', '7px');
  await compact.focus();
  const hint = page.locator('.mar-tooltip:visible');
  await expect(hint).toContainText('Context Window: 42k / 100k tokens (42%)');
  await expect(hint).toContainText('GC: 3 · 12k tokens');
  await expectHintChrome(hint);
  await expect(hint).toContainText(/click to compact/iu);
  await expect(compact).not.toHaveAttribute('title');
  await compact.press('Escape');
  await expect(hint).toHaveCount(0);
  await expect(compact).toBeFocused();
  await compact.press('Enter');
  await expect(page.getByTestId('compact-count')).toHaveText('1');
  await compact.press('Space');
  await expect(page.getByTestId('compact-count')).toHaveText('2');
  await page.getByText('Toggle availability', { exact: true }).press('Enter');
  await expect(compact).toHaveAttribute('aria-disabled', 'true');
  await compact.focus();
  await expect(hint).toContainText('currently unavailable');
  await compact.press('Enter');
  await expect(page.getByTestId('compact-count')).toHaveText('2');
});

test('Escape dismisses a focused hint before its containing dialog', async ({ page }) => {
  await page.goto(`${fixture.url}visual-alignment.html`);
  await page.getByRole('button', { name: 'Open hint dialog', exact: true }).press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Hint dialog', exact: true });
  const action = dialog.getByRole('button', { name: 'Dialog action', exact: true });
  await action.focus();
  await expect(page.locator('.mar-tooltip:visible')).toContainText('Dialog action details');
  await action.press('Escape');
  await expect(page.locator('.mar-tooltip:visible')).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(action).toBeFocused();
  await action.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('Touch Context details stay readable without stealing the compact action', async ({
  browser
}, testInfo) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    await page.goto(`${fixture.url}visual-alignment.html?mobile=1&context-confirm=1`);
    const compact = page.locator('.composer-context-button');
    const hint = page.locator('.mar-tooltip:visible');
    await page.getByRole('button', { name: 'Toggle availability', exact: true }).tap();
    // ARIA disables compaction, not detail reading. Check native hit-testing before tapping.
    const point = await compact.evaluate((button: HTMLButtonElement) => {
      const rect = button.getBoundingClientRect();
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      return {
        x,
        y,
        hit: button.contains(document.elementFromPoint(x, y)),
        disabled: button.disabled
      };
    });
    expect(point.hit).toBe(true);
    expect(point.disabled).toBe(false);
    await page.touchscreen.tap(point.x, point.y);
    const usageLine = 'Context Window: 42k / 100k tokens (42%)';
    const gcLine = 'GC: 3 · 12k tokens';
    await expect(hint).toContainText(usageLine);
    await expect(hint).toContainText(gcLine);
    await expect(hint).toContainText('currently unavailable');
    await expect(compact).toHaveAttribute('aria-disabled', 'true');
    await expect(
      page.getByRole('dialog', { name: 'Compact the current conversation’s context?', exact: true })
    ).toHaveCount(0);
    await expect(page.getByTestId('compact-count')).toHaveText('0');
    await page.getByRole('button', { name: 'Toggle availability', exact: true }).tap();
    await expect(hint).toHaveCount(0);

    await compact.tap();
    const dialog = page.getByRole('dialog', {
      name: 'Compact the current conversation’s context?',
      exact: true
    });
    await expect(dialog).toBeVisible();
    const question = 'Compact the current conversation’s context?';
    const prompt = dialog.getByText(question, { exact: true });
    const stats = dialog.getByText(`${usageLine} ${gcLine}`, { exact: true });
    await expect(prompt).toBeVisible();
    await expect(stats).toBeVisible();
    expect((await stats.innerText()).split('\n')).toEqual([usageLine, gcLine]);
    const questionBox = (await prompt.boundingBox())!;
    await expect(dialog.locator('.mar-message-box__message [data-mar-icon]')).toHaveCount(0);
    await expect(dialog.locator('.mar-ui-dialog__footer')).toHaveCSS('border-top-width', '0px');
    expect((await stats.boundingBox())!.x).toBeCloseTo(questionBox.x, 0);
    expect(await prompt.evaluate((el) => getComputedStyle(el).color)).not.toBe(
      await stats.evaluate((el) => getComputedStyle(el).color)
    );
    expect((await stats.boundingBox())!.y).toBeGreaterThan(questionBox.y + questionBox.height);
    await expect(dialog).toHaveAccessibleDescription(`${usageLine} ${gcLine}`);
    await dialog.locator('.mar-ui-dialog').screenshot({
      animations: 'disabled',
      path: testInfo.outputPath('compact-context-mobile-en.png')
    });
    await expect(hint).toHaveCount(0);
    await expect(page.getByTestId('compact-count')).toHaveText('0');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).tap();
    await expect(dialog).toHaveCount(0);
    await compact.tap();
    await dialog.getByRole('button', { name: 'Compact', exact: true }).tap();
    await expect(page.getByTestId('compact-count')).toHaveText('1');
    await expect(hint).toHaveCount(0);

    await page.goto(`${fixture.url}visual-alignment.html?mobile=1&context-confirm=1&locale=zh-CN`);
    await page.locator('.composer-context-button').tap();
    const chineseDialog = page.getByRole('dialog', { name: '压缩当前会话的上下文？', exact: true });
    await expect(chineseDialog).toHaveAccessibleDescription(
      '上下文窗口：42k / 100k tokens (42%) GC：3 次 · 12k tokens'
    );
    await expect(chineseDialog.getByRole('button', { name: '压缩', exact: true })).toBeVisible();
    await chineseDialog.locator('.mar-ui-dialog').screenshot({
      animations: 'disabled',
      path: testInfo.outputPath('compact-context-mobile-zh.png')
    });
  } finally {
    await context.close();
  }
});

test('Desktop Compact confirmation shows the indicator placeholders with no usage snapshot', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?context-confirm=1&empty-context`);
  const indicator = page.locator('.composer-context-button');
  await indicator.press('Enter');
  const dialog = page.getByRole('dialog', {
    name: 'Compact the current conversation’s context?',
    exact: true
  });
  await expect(dialog.locator('.mar-message-box__message [data-mar-icon]')).toHaveCount(0);
  await expect(dialog).toHaveAccessibleDescription(
    'Context Window: 0 / — tokens (0%) GC: 0 · 0 tokens'
  );
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('compact-count')).toHaveText('0');
});

test('Shared tooltip switches between touch, keyboard and mouse without stale input state', async ({
  browser
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1`);
    const first = page.locator('[data-row="1"]');
    const second = page.locator('[data-row="2"]');
    const hint = page.locator('.mar-tooltip:visible');
    await first.tap();
    await expect(hint).toHaveText('Original 1');
    await second.tap();
    await expect(hint).toHaveCount(0);
    // WebKit may consume the first reverse Tab after a tap. Enter keyboard
    // navigation forwards, then verify both reverse moves and their hints.
    await page.keyboard.press('Tab');
    await expect(page.locator('[data-row="3"]')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(second).toBeFocused();
    await expect(hint).toHaveText('Original 2');
    await page.keyboard.press('Shift+Tab');
    await expect(first).toBeFocused();
    await expect(hint).toHaveText('Original 1');
    await page.keyboard.press('Escape');
    await expect(hint).toHaveCount(0);
    // The last tap can leave the emulated mouse over the second row.
    await page.mouse.move(0, 0);
    await second.hover();
    await expect(hint).toHaveText('Original 2');
    await expect(hint).toHaveCount(1);
  } finally {
    await context.close();
  }
});

test('Hosted model labels preserve dropdown semantics and keyboard selection', async ({ page }) => {
  await page.goto(`${fixture.url}visual-alignment.html?hosted=1`);
  const trigger = page.locator('.conversation-model-slot .mar-ui-select__trigger');
  await expect(trigger).toHaveRole('combobox');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(trigger).toHaveAccessibleDescription('Model One');
  await trigger.locator('span').first().hover();
  // Model selectors expose their visible label and ARIA description without a redundant tooltip.
  await expect(trigger).toContainText('Model One');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await page.mouse.move(0, 0);
  await trigger.focus();
  await trigger.press('Enter');
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await trigger.press('End');
  await page.keyboard.press('Enter');
  await expect(trigger).toContainText('Model Two');
  await expect(trigger).toHaveAccessibleDescription('Model Two');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

for (const theme of ['daylight', 'dark']) {
  test(`Hosted model selector matches workspace selector states in ${theme}`, async ({ page }) => {
    await page.goto(`${fixture.url}visual-alignment.html?hosted=1&model-options=1&theme=${theme}`);
    const hosted = page.locator('.conversation-model-slot .mar-ui-select__field');
    const workspace = page.locator(
      '.composer-toolbar .composer-model-effort-select .mar-ui-select__field'
    );
    await expect(hosted).toBeEnabled();
    await expect(workspace).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(hosted).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(workspace).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await hosted.hover();
    const hostedHover = await hosted.evaluate((element) => ({
      background: getComputedStyle(element).backgroundColor,
      shadow: getComputedStyle(element).boxShadow
    }));
    await workspace.hover();
    await expect(workspace).toHaveCSS('background-color', hostedHover.background);
    await expect(workspace).toHaveCSS('box-shadow', hostedHover.shadow);
    await hosted.click();
    await expect(hosted.getByRole('combobox')).toHaveAttribute('aria-expanded', 'true');
    await expect(hosted).toHaveCSS('background-color', hostedHover.background);
    await expect(hosted).toHaveCSS('box-shadow', 'none');
    await hosted.click();
    await expect(hosted.getByRole('combobox')).toHaveAttribute('aria-expanded', 'false');
    const focusColor = theme === 'daylight' ? 'rgb(23, 78, 158)' : 'rgb(117, 183, 255)';
    for (const [control, surface] of [
      [hosted.getByRole('combobox'), hosted],
      [workspace.getByRole('combobox'), workspace]
    ] as const) {
      await control.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await expect(control).toBeFocused();
      await expect(surface).toHaveCSS('outline-color', focusColor);
      await expect(surface).toHaveCSS('outline-style', 'solid');
      await expect(surface).toHaveCSS('outline-width', '2px');
    }
  });
}

test('Theme action hints do not replace dropdown semantics', async ({ page }) => {
  await page.goto(`${fixture.url}visual-alignment.html?menus=1`);
  const trigger = page.locator('.theme-settings button[aria-haspopup="menu"]').first();
  await expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.focus();
  await expect(page.locator('.mar-tooltip:visible')).toHaveText(
    (await trigger.getAttribute('aria-label')) ?? ''
  );
  await trigger.press('Enter');
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('menuitem', { name: /duplicate/i })).toBeVisible();
  await page.getByRole('menuitem', { name: /duplicate/i }).press('Escape');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
});

function tabLineCenter(indicator: Locator) {
  return indicator.evaluate((tab) => {
    const style = getComputedStyle(tab, '::after');
    const { left, right } = tab.getBoundingClientRect();
    return tab.getAttribute('data-drop-edge') === 'after'
      ? right - parseFloat(style.right) - parseFloat(style.borderRightWidth) / 2
      : left + parseFloat(style.left) + parseFloat(style.borderLeftWidth) / 2;
  });
}

test('Workspace tab drag shows the insertion edge on the hovered half', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto(`${fixture.url}workbench-style.html?locale=en-US&theme=daylight`);
  const strip = page.getByRole('region', { name: 'Workspace tab fixture' });
  const source = strip.getByRole('tab', { name: 'Workspace 0', exact: true });
  const target = strip.getByRole('tab', { name: 'Workspace 1', exact: true }).locator('..');
  await source.hover({ position: { x: 12, y: 12 } });
  await page.mouse.down();
  await expect(source.locator('..')).toHaveClass(/\bdragging\b/u);
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width / 4, box.y + box.height / 2, { steps: 5 });
  await expect(target).toHaveAttribute('data-drop-edge', 'before');
  const marker = (property: string) =>
    target.evaluate(
      (tab, name) => getComputedStyle(tab, '::after').getPropertyValue(`border-${name}`),
      property
    );
  expect(await marker('radius')).toBe('0px');
  expect(await marker('left')).toBe('1px solid rgb(23, 78, 158)');
  expect(await marker('right')).toMatch(/^0px /u);
  await page.mouse.move(box.x + (box.width * 3) / 4, box.y + box.height / 2);
  await expect(target).toHaveAttribute('data-drop-edge', 'after');
  expect(await marker('radius')).toBe('0px');
  expect(await marker('right')).toBe('1px solid rgb(23, 78, 158)');
  expect(await marker('left')).toMatch(/^0px /u);
  const next = strip.getByRole('tab', { name: 'Workspace 2', exact: true }).locator('..');
  const nextBox = (await next.boundingBox())!;
  const gapCenter = (box.x + box.width + nextBox.x) / 2;
  const indicator = strip.locator('.workspace-tab[data-drop-edge]');
  expect(await tabLineCenter(indicator)).toBeCloseTo(gapCenter);
  await page.mouse.move(nextBox.x + nextBox.width / 4, nextBox.y + nextBox.height / 2);
  await expect(next).toHaveAttribute('data-drop-edge', 'before');
  expect(await tabLineCenter(indicator)).toBeCloseTo(gapCenter);
  await page.mouse.up();
  await expect(indicator).toHaveCount(0);
});

test('Workspace tab drag accepts the gap and both outer insertion lines', async ({ page }) => {
  await page.goto(`${fixture.url}workspace-tabs.html?locale=en-US&layout=dynamic`);
  const tabs = page.getByRole('tablist').getByRole('tab');
  const items = page.locator('.workspace-tab[data-tab-id]');
  const drag = async (from: number, to: number, edge: 'before' | 'after') => {
    await tabs.nth(from).hover({ position: { x: 12, y: 12 } });
    await page.mouse.down();
    const target = items.nth(to);
    const box = (await target.boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width * (edge === 'before' ? 0.25 : 0.75), y);
    await expect(target).toHaveAttribute('data-drop-edge', edge);
    const x = await tabLineCenter(target);
    await page.mouse.move(x, y);
    await expect(page.locator('.workspace-tab[data-drop-edge]')).toHaveCount(1);
    await page.mouse.up();
    await expect(page.locator('.workspace-tab[data-drop-edge]')).toHaveCount(0);
  };
  await drag(2, 0, 'after');
  await expect(tabs.nth(1)).toHaveAccessibleName('Workspace three');
  await drag(1, 0, 'before');
  await expect(tabs.first()).toHaveAccessibleName('Workspace three');
  await drag(0, 2, 'after');
  await expect(tabs.last()).toHaveAccessibleName('Workspace three');
});

test('Shared tooltip follows keyboard focus on real tree rows and workspace tabs', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?shared-tooltip=1`);
  const row = page.getByRole('treeitem', { name: 'Fixture workspace' });
  await row.focus();
  await expect(page.locator('.mar-tooltip:visible')).toHaveText('Fixture workspace');
  await row.hover();
  await page.mouse.move(0, 0);
  await expect(row).toBeFocused();
  await expect(page.locator('.mar-tooltip:visible')).toHaveText('Fixture workspace');
  await page.goto(`${fixture.url}workspace-tabs.html?locale=en-US`);
  const tab = page.getByRole('tab', { name: 'Workspace one', exact: true });
  await tab.focus();
  await expect(page.locator('.mar-tooltip:visible')).toHaveText('Workspace one');
});

for (const theme of ['daylight', 'dark']) {
  test(`Workspace header toggle keeps hover and focus inset from the divider: ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 850 });
    await page.goto(
      `${fixture.url}workspace-tabs.html?locale=en-US&placement=header&layout=dynamic&theme=${theme}`
    );
    const toggle = page.getByRole('button', { name: 'Collapse sidebar', exact: true });
    for (const expanded of [true, false]) {
      const button = page.locator('.workbench-tree-toggle');
      await expect(button).toHaveAttribute('aria-expanded', String(expanded));
      await button.hover();
      await expect(button).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      const spacing = await button.evaluate((element) => {
        const button = element.getBoundingClientRect();
        const header = element.closest('header')!.getBoundingClientRect();
        return {
          left: button.left - header.left,
          top: button.top - header.top,
          bottom: header.bottom - button.bottom
        };
      });
      expect(spacing.left).toBeGreaterThanOrEqual(4);
      expect(spacing.top).toBeGreaterThanOrEqual(4);
      expect(spacing.bottom).toBeGreaterThanOrEqual(4);
      await button.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await expect(button).toBeFocused();
      await expect(button).not.toHaveCSS('outline-style', 'none');
      await page.locator('.workbench-header').screenshot({
        path: testInfo.outputPath(`header-toggle-${expanded ? 'expanded' : 'collapsed'}.png`)
      });
      await button.click();
    }
    await expect(toggle).toBeVisible();
  });
}

test('Workspace header tabs scroll horizontally without vertical overflow or clipped labels', async ({
  page
}, testInfo) => {
  for (const layout of ['static', 'dynamic']) {
    await page.setViewportSize({ width: 1280, height: 850 });
    await page.goto(
      `${fixture.url}workspace-tabs.html?locale=en-US&placement=header&layout=${layout}`
    );
    const list = page.getByRole('tablist');
    await expect(list).toBeVisible();
    const geometry = await list.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return {
        width: element.clientWidth,
        contentWidth: element.scrollWidth,
        overflowY: getComputedStyle(element).overflowY,
        top: bounds.top,
        bottom: bounds.bottom,
        tabs: [...element.querySelectorAll('.workspace-tab')].map((tab) => {
          const box = tab.getBoundingClientRect();
          const content = tab.querySelector('.workspace-tab-content')!.getBoundingClientRect();
          return {
            top: box.top,
            bottom: box.bottom,
            contentTop: content.top,
            contentBottom: content.bottom
          };
        })
      };
    });
    expect(geometry.overflowY).toBe('hidden');
    expect(geometry.contentWidth).toBeGreaterThan(geometry.width);
    for (const tab of geometry.tabs) {
      expect(tab.top).toBeGreaterThanOrEqual(geometry.top);
      expect(tab.bottom).toBeLessThanOrEqual(geometry.bottom);
      expect(tab.contentTop).toBeGreaterThanOrEqual(geometry.top);
      expect(tab.contentBottom).toBeLessThanOrEqual(geometry.bottom);
    }
    await list.hover();
    await page.mouse.wheel(0, 150);
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(0);
    await page.getByRole('button', { name: 'Browse next workspace tabs' }).click();
    await expect.poll(() => list.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    const lastTab = page.getByRole('tab', {
      name: layout === 'dynamic' ? 'Workspace three' : 'Workspace two',
      exact: true
    });
    await lastTab.click();
    await expect(lastTab).toHaveAttribute('aria-selected', 'true');
    const bounds = (await list.boundingBox())!;
    for (const label of await lastTab
      .locator('.workspace-tab-content > span, .workspace-tab-node-label')
      .all()) {
      const box = (await label.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(bounds.y);
      expect(box.y + box.height).toBeLessThanOrEqual(bounds.y + bounds.height);
    }
    await page.locator('.workbench-header').screenshot({
      path: testInfo.outputPath(`workspace-header-${layout}.png`)
    });
  }
});

test('Workspace dropdown reveals only the clipped part of a composite menu item', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  const longName = `Workspace two — ${'long workspace name '.repeat(12).trimEnd()}`;
  const query = new URLSearchParams({
    locale: 'en-US',
    placement: 'header',
    layout: 'dynamic',
    'long-menu-label': longName
  });
  await page.goto(`${fixture.url}workspace-tabs.html?${query}`);
  const trigger = page.getByRole('button', { name: 'All open workspaces', exact: true });
  await trigger.click();
  const menu = page.getByRole('menu');
  const longItem = menu.getByRole('menuitem', { name: /^Workspace two/u });
  const shortItem = menu.getByRole('menuitem', { name: /^Workspace three/u });
  const tooltip = page.getByRole('tooltip');
  await expect(longItem).toHaveAccessibleName(`${longName} Medium Node display`);
  await expect
    .poll(() =>
      longItem
        .getByText(longName, { exact: true })
        .evaluate((label) => label.scrollWidth > label.clientWidth)
    )
    .toBe(true);
  await longItem.hover();
  await expect(tooltip).toHaveText(longName);
  await shortItem.hover();
  await expect(tooltip).toBeHidden();

  await page.mouse.move(0, 0);
  await page.keyboard.press('Escape');
  await trigger.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(longItem).toBeFocused();
  await expect(tooltip).toHaveText(longName);
  await longItem.press('Enter');
  await expect(menu).toBeHidden();
  await expect(tooltip).toBeHidden();
  await expect(page.getByRole('tab', { name: longName, exact: true })).toHaveAttribute(
    'aria-selected',
    'true'
  );
});

test('Workspace dropdown reveals nested clipped node labels', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  const nodeName = `Node — ${'long node name '.repeat(20).trimEnd()}`;
  const query = new URLSearchParams({
    locale: 'en-US',
    placement: 'header',
    layout: 'dynamic',
    'long-menu-node': nodeName
  });
  await page.goto(`${fixture.url}workspace-tabs.html?${query}`);
  const trigger = page.getByRole('button', { name: 'All open workspaces', exact: true });
  const menu = page.getByRole('menu');
  const tooltip = page.getByRole('tooltip');
  await trigger.press('ArrowDown');

  for (const name of ['Workspace one', 'Workspace two']) {
    const item = menu.getByRole('menuitem', { name: `${name} ${nodeName}`, exact: true });
    await expect(item).toBeFocused();
    await expect
      .poll(() =>
        item
          .getByText(nodeName, { exact: true })
          .evaluate((label) => label.scrollWidth > label.clientWidth)
      )
      .toBe(true);
    await expect(tooltip).toHaveText(nodeName);
    await expect(item).not.toHaveAttribute('aria-describedby');
    await page.keyboard.press('ArrowDown');
  }

  const direct = menu.getByRole('menuitem', { name: /^Workspace one/u });
  await direct.getByText(nodeName, { exact: true }).hover();
  await expect(tooltip).toHaveText('Peer-to-peer connection available (Private network IPv4 UDP)');
});

test('Workspace Tab context menu fits its short commands without an anchor arrow', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.goto(
    `${fixture.url}workspace-tabs.html?locale=zh-CN&placement=header&layout=dynamic&theme=dark`
  );
  const tab = page.getByRole('tab', { name: 'Workspace one', exact: true });
  await tab.click({ button: 'right' });
  const menu = page.getByRole('menu');
  const unpin = menu.getByRole('menuitem', { name: '取消固定', exact: true });
  await expect(unpin).toBeVisible();
  await expect(unpin.locator('[data-mar-icon="pin-off"]')).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: '关闭' })).toBeDisabled();
  await expect(menu).not.toHaveAttribute('data-arrow');
  const { width, rootFontSize, rowsFit } = await menu.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return {
      width: bounds.width,
      rootFontSize: parseFloat(getComputedStyle(document.documentElement).fontSize),
      rowsFit: [...element.querySelectorAll('[role=menuitem]')].every((item) => {
        const row = item.getBoundingClientRect();
        return (
          Math.abs(row.left - bounds.left - 6) < 0.5 && Math.abs(bounds.right - row.right - 6) < 0.5
        );
      })
    };
  });
  expect(width).toBeLessThan(10 * rootFontSize);
  expect(rowsFit).toBe(true);
  await menu.screenshot({ path: testInfo.outputPath('workspace-tab-context-menu.png') });
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();

  const ordinary = page.getByRole('tab', { name: 'Workspace three', exact: true });
  await ordinary.scrollIntoViewIfNeeded();
  await expect(ordinary).toBeInViewport({ ratio: 0.99 });
  await ordinary.click({ button: 'right' });
  const pin = menu.getByRole('menuitem', { name: '固定', exact: true });
  await expect(pin.locator('[data-mar-icon="pin"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
});

for (const theme of ['daylight', 'dark']) {
  test(`Workspace pinned and ordinary tabs scroll together and preserve keyboard focus: ${theme}`, async ({
    page
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 850 });
    for (const placement of ['header', 'body']) {
      await page.goto(
        `${fixture.url}workspace-tabs.html?locale=en-US&layout=boundary&placement=${placement}&theme=${theme}`
      );
      if (theme === 'dark') await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      else await expect(page.locator('html')).not.toHaveAttribute('data-theme');
      const list = page.getByRole('tablist');
      const previous = page.getByRole('button', { name: 'Browse previous workspace tabs' });
      const next = page.getByRole('button', { name: 'Browse next workspace tabs' });
      const pin = list.getByRole('button', { name: 'Unpin Workspace two' });
      const tab = list.getByRole('tab', { name: 'Workspace three', exact: true });
      const positions = () =>
        list.evaluate((element) => ({
          scrollLeft: element.scrollLeft,
          left: [...element.querySelectorAll('[role="tab"]')].map(
            (tab) => tab.getBoundingClientRect().left
          )
        }));
      await expect(next).toBeEnabled();
      await expect(previous).toBeDisabled();
      const start = await positions();
      await list.hover();
      await page.mouse.wheel(52, 0);
      await expect.poll(() => list.evaluate((element) => element.scrollLeft)).toBeGreaterThan(20);
      const scrolled = await positions();
      for (const [index, left] of scrolled.left.entries()) {
        expect(start.left[index]! - left).toBeCloseTo(scrolled.scrollLeft - start.scrollLeft, 0);
      }
      await expect(pin).toHaveCSS('opacity', '1');
      await list.screenshot({ path: testInfo.outputPath(`${placement}-scrolled.png`) });
      await previous.click();
      await expect(previous).toBeDisabled();

      await page.locator('main').evaluate((element) => {
        element.style.maxWidth = '440px';
      });
      await expect(tab).not.toBeInViewport({ ratio: 0.99 });
      await pin.focus();
      await page.keyboard.press('Tab');
      await expect(tab).toBeFocused();
      await expect(tab).toBeInViewport({ ratio: 0.99 });
      await expect(tab).toHaveAttribute('aria-selected', 'false');
      await page.keyboard.press('Tab');
      await expect(list.getByRole('button', { name: 'Close Workspace three' })).toBeFocused();
      await expect(tab).toHaveAttribute('aria-selected', 'false');
      await page.keyboard.press('Shift+Tab');
      await expect(tab).toBeFocused();
      await tab.press('Enter');
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      const focus = await tab.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          visible: element.matches(':focus-visible'),
          width: parseFloat(style.outlineWidth),
          offset: parseFloat(style.outlineOffset),
          color: style.outlineColor
        };
      });
      expect(focus.visible).toBe(true);
      expect(focus.color).toBe(theme === 'daylight' ? 'rgb(23, 78, 158)' : 'rgb(117, 183, 255)');
      expect(focus.width).toBeGreaterThan(0);
      expect(focus.offset + focus.width).toBeLessThanOrEqual(0);
      await list.screenshot({
        path: testInfo.outputPath(`${placement}-focus.png`),
        animations: 'disabled'
      });
    }
  });
}

for (const [placement, width] of [
  ['header', 1280],
  ['body', 390]
] as const) {
  test(`Workspace tab actions keep the same icon, padding and transparent hover: ${placement}`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${fixture.url}workspace-tabs.html?layout=boundary&placement=${placement}`);
    for (const [id, selector] of [
      ['workspace-3', '.tab-close'],
      ['workspace-2', '.tab-pin']
    ] as const) {
      const tab = page.locator(`[data-tab-id="node-1:${id}"]`);
      const action = tab.locator(selector);
      // Fine pointers reveal the inactive close button by hovering its parent tab first.
      await tab.hover();
      await action.hover();
      await expect(action).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(action).toHaveCSS('width', '24px');
      await expect(action).toHaveCSS('height', '24px');
      await expect(action).toHaveCSS('padding', '2px');
      await expect(action.locator('svg')).toHaveCSS('width', '14px');
      await expect(action.locator('svg')).toHaveCSS('height', '14px');
      await page.keyboard.press('Tab');
      await action.focus();
      await expect(action).toHaveCSS('outline-style', 'solid');
      await expect(action).toHaveCSS('outline-offset', '-2px');
      // Hit the padding, outside the glyph, without activating the tab beneath it.
      await action.click({ position: { x: 1, y: 12 } });
      if (selector === '.tab-close') await expect(tab).toHaveCount(0);
      else await expect(tab.locator('.tab-close')).toHaveCount(1);
      await expect(page.getByRole('tab', { selected: true })).toHaveText(/Workspace one/);
    }
  });

  test(`Workspace tab selection stays distinct from keyboard focus: ${placement}`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ forcedColors: 'active' });
    await page.goto(`${fixture.url}workspace-tabs.html?layout=boundary&placement=${placement}`);
    const list = page.getByRole('tablist');
    const first = list.getByRole('tab', { name: 'Workspace one', exact: true });
    const second = list.getByRole('tab', { name: 'Workspace two', exact: true });
    await second.focus();
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await expect(second).toHaveAttribute('aria-selected', 'false');
    await expect(second).toBeFocused();
    await expect(second).not.toHaveCSS('outline-style', 'none');
    const active = list.locator('.workspace-tab.active');
    const forced = await page.evaluate(() => matchMedia('(forced-colors: active)').matches);
    if (forced) await expect(active).toHaveCSS('outline-style', 'solid');
    await list.screenshot({ path: test.info().outputPath('focused-neighbor.png') });
    await second.press('Enter');
    await expect(second).toHaveAttribute('aria-selected', 'true');
    await expect(first).toHaveAttribute('aria-selected', 'false');
    await first.focus();
    await expect(active).toContainText('Workspace two');
    if (forced) await expect(active).toHaveCSS('outline-style', 'solid');
    await list.screenshot({ path: test.info().outputPath('committed-tab.png') });
  });

  test(`Workspace tabs fade only at scrollable edges: ${placement}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${fixture.url}workspace-tabs.html?layout=boundary&placement=${placement}`);
    const list = page.getByRole('tablist');
    const edges = () =>
      list.evaluate((el) => {
        const style = getComputedStyle(el);
        return ['left', 'right'].map(
          (side) =>
            style.maskImage !== 'none' && parseFloat(style.getPropertyValue(`--fade-${side}`)) > 0
        );
      });
    await expect.poll(edges).toEqual([false, true]);
    await list.evaluate((el) => {
      el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
    });
    await expect.poll(edges).toEqual([true, true]);
    // A fully visible tab can still sit underneath the fade. Focus must reveal its outline.
    const third = list.getByRole('tab').nth(2);
    await third.evaluate((tab) => {
      const strip = tab.closest('[role="tablist"]')!;
      strip.scrollLeft += tab.getBoundingClientRect().left - strip.getBoundingClientRect().left - 3;
      tab.focus({ preventScroll: true });
    });
    await expect
      .poll(() =>
        third.evaluate((tab) => {
          const strip = tab.closest('[role="tablist"]')!;
          return tab.getBoundingClientRect().left - strip.getBoundingClientRect().left;
        })
      )
      .toBeGreaterThanOrEqual(15);
    await list.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
    });
    await expect.poll(edges).toEqual([true, false]);
    await page.goto(`${fixture.url}workspace-tabs.html?tab-count=1&placement=${placement}`);
    await expect(list).toHaveCSS('mask-image', 'none');
  });

  test(`Workspace background updates do not scroll back to an offscreen active tab: ${placement}`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      `${fixture.url}workspace-tabs.html?locale=en-US&layout=boundary&placement=${placement}`
    );
    const list = page.getByRole('tablist');
    const active = list.getByRole('tab', { name: 'Workspace one', exact: true });
    await expect(active).toBeInViewport({ ratio: 0.99 });
    const tabWidth = () => active.evaluate((element) => element.getBoundingClientRect().width);
    const initialWidth = await tabWidth();
    const browsingOffset = await list.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
      return element.scrollLeft;
    });
    await expect(active).not.toBeInViewport();
    const offsetAfterLayout = () =>
      list.evaluate(async (element) => {
        // Let resize notifications and any resulting scroll render before checking the offset.
        for (let frame = 0; frame < 5; frame++) await new Promise(requestAnimationFrame);
        return element.scrollLeft;
      });
    await page.getByRole('button', { name: 'Toggle status', exact: true }).click();
    await expect.poll(tabWidth).toBeGreaterThan(initialWidth);
    expect(await offsetAfterLayout()).toBeCloseTo(browsingOffset, 0);

    await page.getByRole('button', { name: 'Remember session', exact: true }).click();
    expect(await offsetAfterLayout()).toBeCloseTo(browsingOffset, 0);
    await expect(active).not.toBeInViewport();
    await expect(active).toHaveAttribute('aria-selected', 'true');
    if (placement === 'header') {
      await page.getByRole('button', { name: 'All open workspaces' }).click();
      await page.getByRole('menuitem', { name: /^Workspace one\b/u }).click();
      await expect(active).toBeInViewport({ ratio: 0.99 });
    }
  });
}

test('Compact Workspace tab More uses the shared icon hover treatment without a divider', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 560, height: 844 });
  for (const theme of ['dark', 'daylight']) {
    await page.goto(
      `${fixture.url}workspace-tabs.html?locale=en-US&layout=boundary&theme=${theme}`
    );
    const more = page.getByRole('button', { name: 'More workspace tab actions' });
    const strip = page.locator('.workspace-tab-strip');
    await expect(more).toHaveCSS('width', '32px');
    await expect(more).toHaveCSS('border-left-width', '0px');
    const overlay = await more.evaluate((button) => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--mar-ui-action-hover-overlay)';
      button.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    });
    await more.hover();
    await expect(more).toHaveCSS('background-color', overlay);
    await expect(more).not.toHaveCSS('border-radius', '0px');
    await more.click();
    const menu = page.getByRole('menu', { name: 'Workspace one' });
    await expect(menu).toHaveCSS('opacity', '1');
    await expect(menu.locator('.mar-ui-dropdown-item--divided')).toHaveCount(0);
    const bounds = (await strip.boundingBox())!;
    const menuBounds = (await menu.boundingBox())!;
    const y = Math.floor(bounds.y);
    await page.screenshot({
      path: testInfo.outputPath(`workspace-tabs-more-${theme}.png`),
      clip: { x: 0, y, width: 560, height: Math.ceil(menuBounds.y + menuBounds.height + 12) - y }
    });
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(more).toBeFocused();
  }
});

test.describe('Mobile Workspace tabs', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('The shared More menu manages a single tab without overflow or activation', async ({
    page
  }, testInfo) => {
    await page.goto(`${fixture.url}workspace-tabs.html?locale=en-US&placement=header&tab-count=1`);
    const list = page.getByRole('tablist');
    const tab = list.getByRole('tab', { name: 'Workspace one', exact: true });
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    expect(await list.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

    const more = page.getByRole('button', { name: 'More workspace tab actions', exact: true });
    await expect(more).toBeVisible();
    await more.tap();
    const actions = page.getByRole('menu', { name: 'Workspace one' });
    await expect(actions.getByRole('menuitem')).toHaveText([
      'Pin',
      'Move left',
      'Move right',
      'Close'
    ]);
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(actions).toHaveCSS('opacity', '1');
    await page.screenshot({
      path: testInfo.outputPath('workspace-tabs-mobile-more-menu.png'),
      clip: { x: 0, y: 24, width: 390, height: 205 }
    });
    await actions.getByRole('menuitem', { name: 'Pin', exact: true }).click();
    await expect(list.locator('.workspace-tab')).toHaveClass(/pinned/u);
    await expect(tab).toHaveAttribute('aria-selected', 'true');
  });

  test('The shared More menu follows the current tab and reorders only that tab', async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}workspace-tabs.html?locale=en-US&placement=header&layout=dynamic&tab-count=3`
    );
    const list = page.getByRole('tablist');
    const first = list.getByRole('tab', { name: 'Workspace one', exact: true });
    const third = list.getByRole('tab', { name: 'Workspace three', exact: true });
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await third.click();

    await page.getByRole('button', { name: 'More workspace tab actions', exact: true }).click();
    const actions = page.getByRole('menu', { name: 'Workspace three' });
    await expect(actions.getByRole('menuitem', { name: 'Move right', exact: true })).toBeDisabled();
    await actions.getByRole('menuitem', { name: 'Move left', exact: true }).click();
    await expect
      .poll(() =>
        list
          .locator('.workspace-tab')
          .evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute('data-tab-id')))
      )
      .toEqual(['node-1:workspace-1', 'node-1:workspace-3', 'node-1:workspace-2']);
    await expect(first).toHaveAttribute('aria-selected', 'false');
    await expect(third).toHaveAttribute('aria-selected', 'true');
  });

  test('Mobile Back dismisses selected tab actions without switching or reordering tabs', async ({
    page
  }) => {
    await page.goto(`${fixture.url}workspace-tabs.html?locale=en-US&layout=dynamic&tab-count=3`);
    const list = page.getByRole('tablist');
    const active = list.getByRole('tab', { name: 'Workspace one', exact: true });
    const target = list.getByRole('tab', { name: 'Workspace three', exact: true });
    const initialOrder = await list
      .locator('.workspace-tab')
      .evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute('data-tab-id')));
    const initialHistoryLength = await page.evaluate(() => history.length);
    await page.getByRole('button', { name: 'More workspace tab actions', exact: true }).click();
    const actions = page.getByRole('menu', { name: 'Workspace one' });
    await expect(actions).toBeVisible();
    await expect.poll(() => page.evaluate(() => history.length)).toBe(initialHistoryLength + 1);

    await page.evaluate(() => history.back());

    await expect(actions).toBeHidden();
    await expect(active).toHaveAttribute('aria-selected', 'true');
    await expect(target).toHaveAttribute('aria-selected', 'false');
    expect(
      await list
        .locator('.workspace-tab')
        .evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute('data-tab-id')))
    ).toEqual(initialOrder);
  });

  test('Right-clicking a mobile tab cancels the native menu and opens its actions without activating it', async ({
    page
  }) => {
    await page.goto(
      `${fixture.url}workspace-tabs.html?locale=en-US&placement=header&layout=dynamic&tab-count=3`
    );
    await page.evaluate(() => {
      document.addEventListener(
        'contextmenu',
        (event) => {
          (window as unknown as { lastContextMenuEvent: Event }).lastContextMenuEvent = event;
        },
        true
      );
    });
    const active = page.getByRole('tab', { name: 'Workspace one', exact: true });
    const target = page.getByRole('tab', { name: 'Workspace three', exact: true });
    await expect(active).toHaveAttribute('aria-selected', 'true');
    // Finish browsing the strip before opening a point menu that closes on scroll.
    await page.getByRole('tablist').evaluate((list) => {
      list.scrollTo({ left: list.scrollWidth, behavior: 'instant' });
    });
    await expect(target).toBeInViewport({ ratio: 0.99 });
    await target.click({ button: 'right' });
    const actions = page.getByRole('menu', { name: 'Workspace three' });
    await expect(actions).toBeVisible();
    expect(
      await page.evaluate(
        () =>
          (window as unknown as { lastContextMenuEvent: Event }).lastContextMenuEvent
            .defaultPrevented
      )
    ).toBe(true);
    await expect(active).toHaveAttribute('aria-selected', 'true');
    await expect(target).toHaveAttribute('aria-selected', 'false');
    await page.getByRole('button', { name: 'More workspace tab actions' }).tap();
    await expect(page.getByRole('menu', { name: 'Workspace one' })).toBeVisible();
    await expect(page.getByRole('menu', { name: 'Workspace three' })).toBeHidden();
  });

  test('Scroll pinned and ordinary tabs in the same strip', async ({ page, browserName }) => {
    await page.goto(`${fixture.url}workspace-tabs.html?locale=en-US&layout=boundary`);
    const list = page.getByRole('tablist');
    const first = list.getByRole('tab', { name: 'Workspace one', exact: true });
    const last = list.getByRole('tab', { name: 'Workspace 6', exact: true });
    await expect(first).toBeInViewport({ ratio: 0.99 });
    await expect(page.getByRole('button', { name: 'All open workspaces' })).toBeHidden();
    await expect(page.getByRole('button', { name: 'More workspace tab actions' })).toBeVisible();
    const box = (await list.boundingBox())!;
    const x = box.x + box.width * 0.8;
    const y = box.y + box.height / 2;
    if (browserName === 'chromium') {
      const touch = await page.context().newCDPSession(page);
      try {
        await touch.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ x, y }]
        });
        for (let step = 1; step <= 8; step++) {
          await touch.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: x - (box.width * 0.6 * step) / 8, y }]
          });
        }
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } finally {
        await touch.detach();
      }
    } else {
      await page.mouse.move(x, y);
      await page.mouse.wheel(box.width * 0.6, 0);
    }
    await expect(first).not.toBeInViewport();
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await list.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
    });
    await expect(last).toBeInViewport({ ratio: 0.99 });
    await last.tap();
    await expect(last).toHaveAttribute('aria-selected', 'true');
  });
});

test('Performance details toggle on click without a tooltip or arrow', async ({ page }) => {
  await page.goto(`${fixture.url}visual-alignment.html?performance=1`);
  const trigger = page.locator('.web-performance-indicator');
  const panel = page.locator('.web-performance-panel');
  const popover = page.locator('.mar-ui-popover').filter({ has: panel });
  await expect(trigger).toHaveCSS('border-top-width', '0px');
  await expect(trigger).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.clock.install();
  await trigger.hover();
  await trigger.focus();
  await page.clock.runFor(1000);
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(trigger).not.toHaveAttribute('title', /.+/);
  await expect(panel).toBeHidden();
  await expect(page.getByRole('tooltip')).toHaveCount(0);

  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(panel).toBeVisible();
  await expect(trigger).toHaveAttribute('aria-controls', (await panel.getAttribute('id'))!);
  await expect(popover).toHaveCSS('border-top-width', '1px');
  await expect(popover).toHaveCSS('box-shadow', / 0px 10px 24px 0px$/);
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  expect(await popover.evaluate((element) => getComputedStyle(element, '::before').content)).toBe(
    'none'
  );

  await page.mouse.move(1, 1);
  await page.clock.runFor(400);
  await expect(panel).toBeVisible();
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(panel).toBeHidden();
});

test('Performance diagnostics copy uses a compact independent hover surface', async ({
  page
}, testInfo) => {
  await page.addInitScript(() => {
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        readText: async () => copied,
        writeText: async (text: string) => {
          copied = text;
        }
      }
    });
  });
  for (const [theme, locale, copyName, hoverOverlay] of [
    ['dark', 'zh-CN', '复制详细诊断信息', 'rgba(255, 255, 255, 0.1)'],
    ['daylight', 'en-US', 'Copy detailed diagnostics', 'rgba(0, 95, 214, 0.08)']
  ] as const) {
    await page.goto(
      `${fixture.url}visual-alignment.html?performance=1&theme=${theme}&locale=${locale}`
    );
    const trigger = page.locator('.web-performance-indicator');
    const panel = page.locator('.web-performance-panel');
    const copy = panel.getByRole('button', { name: copyName, exact: true });
    const icon = copy.locator('[data-mar-icon="copy"]');
    // An editable row fill may match the popup background and must not drive icon feedback.
    await page.evaluate(() => {
      const root = document.documentElement;
      root.style.setProperty(
        '--mar-fill-row-hover',
        getComputedStyle(root).getPropertyValue('--mar-control-bg-color-overlay').trim()
      );
    });
    await trigger.hover();
    await expect(trigger).toHaveCSS('background-color', hoverOverlay);
    await trigger.click();
    await expect(copy).toBeVisible();
    const box = (await copy.boundingBox())!;
    const compactSize = await copy.evaluate((element) =>
      parseFloat(getComputedStyle(element).getPropertyValue('--mar-compact-control-size'))
    );
    expect(box.width).toBeCloseTo(compactSize);
    expect(box.height).toBeCloseTo(compactSize);

    const idleColor = await icon.evaluate((element) => getComputedStyle(element).color);
    const transparent = 'rgba(0, 0, 0, 0)';
    await expect(copy).toHaveCSS('background-color', transparent);
    await copy.hover();
    await expect(copy).toHaveCSS('background-color', hoverOverlay);
    await expect(icon).not.toHaveCSS('color', idleColor);
    await expect(icon).toHaveCSS('color', await copy.evaluate((el) => getComputedStyle(el).color));
    await expect(page.getByRole('tooltip')).toHaveText(copyName);
    await panel.screenshot({ path: testInfo.outputPath(`performance-copy-hover-${theme}.png`) });

    await page.mouse.move(box.x - 1, box.y + box.height / 2);
    await expect(copy).toHaveCSS('background-color', transparent);
    await trigger.press('Tab');
    await expect(copy).toBeFocused();
    await expect(copy).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Enter');
    const clipboardText = () => page.evaluate(() => navigator.clipboard.readText());
    await expect.poll(clipboardText).not.toBe('');
    expect(JSON.parse(await clipboardText())).toMatchObject({
      snapshot: expect.any(Object),
      longTasks: expect.any(Array)
    });
  }
});

test('Performance popup stays beside the trigger near the viewport edge', async ({
  page
}, testInfo) => {
  await page.setViewportSize({ width: 1000, height: 750 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${fixture.url}visual-alignment.html?performance=1`);
  const trigger = page.locator('.web-performance-indicator');
  await trigger.evaluate((element) => {
    element.style.cssText = 'position: fixed; left: 12px; bottom: 8px; width: 32px; height: 24px';
  });
  const popup = page
    .locator('.mar-ui-popover')
    .filter({ has: page.locator('.web-performance-panel') });
  await trigger.click();
  await expect(popup).toHaveAttribute('data-side', 'right');
  const target = (await trigger.boundingBox())!;
  const panel = (await popup.boundingBox())!;
  expect(panel.x).toBeGreaterThan(target.x + target.width);
  expect(Math.abs(panel.y + panel.height - target.y - target.height)).toBeLessThan(1);
  await expect(popup).toBeInViewport({ ratio: 1 });
  await page.screenshot({
    clip: { ...panel, x: panel.x - 12, width: panel.width + 12 },
    path: testInfo.outputPath('performance-popup-corner.png')
  });
});

test('Escape from the performance details returns focus without reopening the panel', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?performance=1`);
  const trigger = page.locator('.web-performance-indicator');
  const panel = page.locator('.web-performance-panel');
  await trigger.press('Enter');
  await expect(panel).toBeVisible();
  await trigger.press('Tab');
  await expect(panel.getByRole('button')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.press('Space');
  await expect(panel).toBeVisible();
  await trigger.press('Escape');
  await expect(panel).toBeHidden();
});

test('Escape from pointer-opened performance details returns quietly to its trigger', async ({
  page
}) => {
  await page.goto(`${fixture.url}visual-alignment.html?performance=1`);
  const trigger = page.locator('.web-performance-indicator');
  const panel = page.locator('.web-performance-panel');
  for (const enterPanel of [false, true]) {
    await trigger.click();
    await expect(panel).toBeVisible();
    if (enterPanel) {
      // Move focus with a real pointer without activating the copy action.
      await panel.getByRole('button').hover();
      await page.mouse.down();
      await page.mouse.move(0, 0);
      await page.mouse.up();
      await expect(panel.getByRole('button')).toBeFocused();
    }
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveCSS('outline-style', 'none');
  }
  await page.keyboard.press('Space');
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toHaveCSS('outline-style', 'none');
  await page.keyboard.press('Enter');
  await expect(panel).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('button')).toBeFocused();
  await expect(panel.getByRole('button')).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toHaveCSS('outline-style', 'solid');
});

test('An outside click dismisses performance details without stealing focus', async ({ page }) => {
  await page.goto(`${fixture.url}visual-alignment.html?performance=1`);
  const trigger = page.locator('.web-performance-indicator');
  const panel = page.locator('.web-performance-panel');
  const outside = page.locator('.activity-center-trigger');
  await trigger.click();
  await expect(panel).toBeVisible();
  await outside.focus();
  await expect(panel).toBeVisible();
  await outside.click();
  await expect(panel).toBeHidden();
  await expect(outside).toHaveAttribute('aria-expanded', 'true');
  await expect(outside).toBeFocused();
});

for (const theme of ['daylight', 'dark']) {
  for (const width of [390, 767, 768, 1280]) {
    test(`Session performance clears the final row and keeps compact bottom spacing: ${theme}, ${width}px`, async ({
      browser
    }, testInfo) => {
      const context = await browser.newContext({
        viewport: { width, height: 700 },
        isMobile: width < 768,
        hasTouch: width < 768
      });
      try {
        const page = await context.newPage();
        await page.goto(`${fixture.url}visual-alignment.html?session-performance=1&theme=${theme}`);
        const info = page.locator('.session-performance-info');
        await expect(info).toBeVisible();
        await page.locator('.conversation-scroll').evaluate(async (element) => {
          const scroll = element as HTMLElement;
          const maxScroll = scroll.scrollHeight - scroll.clientHeight;
          if (scroll.scrollTop === maxScroll) return;
          await new Promise<void>((resolve) => {
            scroll.addEventListener('scroll', () => resolve(), { once: true });
            scroll.scrollTop = maxScroll;
          });
        });
        const geometry = await page.evaluate(() => {
          const region = document.querySelector('.conversation-scroll-region')!;
          const status = document.querySelector('.conversation-status')!;
          const info = document.querySelector('.session-performance-info')!;
          const lastRow = document.querySelector('[data-testid="last-row"]')!;
          const regionBox = region.getBoundingClientRect();
          const statusBox = status.getBoundingClientRect();
          const infoBox = info.getBoundingClientRect();
          return {
            bottomGap: regionBox.bottom - statusBox.bottom,
            infoTopGap: infoBox.top - statusBox.top,
            infoBottomGap: statusBox.bottom - infoBox.bottom,
            infoTop: infoBox.top,
            lastRowBottom: lastRow.getBoundingClientRect().bottom,
            rootFontSize: Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
          };
        });
        expect(geometry.bottomGap).toBeGreaterThanOrEqual(0);
        expect(geometry.bottomGap).toBeCloseTo(geometry.rootFontSize * 0.25, 1);
        expect(geometry.infoTopGap).toBeGreaterThanOrEqual(0);
        expect(geometry.infoBottomGap).toBeGreaterThanOrEqual(0);
        if (width < 768) expect(geometry.lastRowBottom).toBeLessThanOrEqual(geometry.infoTop);
        if (width < 768) await info.tap();
        else await info.focus();
        await expect(page.locator('.mar-tooltip:visible')).toContainText('420 ms');
        await expect(page.locator('.mar-tooltip:visible')).toContainText('42.0');
        const hintBox = (await page.locator('.mar-tooltip:visible').boundingBox())!;
        expect(hintBox.x).toBeGreaterThanOrEqual(0);
        expect(hintBox.x + hintBox.width).toBeLessThanOrEqual(width);
        expect(hintBox.y).toBeGreaterThanOrEqual(0);
        expect(hintBox.y + hintBox.height).toBeLessThanOrEqual(700);
        await page.screenshot({ path: testInfo.outputPath('session-performance-hint.png') });
        if (width >= 768) {
          const hint = page.locator('.mar-tooltip:visible');
          for (const key of ['Enter', 'Space']) {
            await page.keyboard.press('Escape');
            await expect(hint).toBeHidden();
            await expect(info).toBeFocused();
            await page.keyboard.press(key);
            await expect(hint).toContainText('420 ms');
            await expect(info).toBeFocused();
          }
          await page.keyboard.press('Tab');
          await expect(info).not.toBeFocused();
          await expect(hint).toBeHidden();
          await info.hover();
          await expect(hint).toContainText('420 ms');
          await page.mouse.down();
          expect(await hint.isVisible()).toBe(true);
          await page.mouse.up();
          await info.click();
          await expect(hint).toContainText('420 ms');
          await page.mouse.move(0, 0);
          await expect(hint).toBeHidden();
          await info.click();
          await expect(hint).toContainText('42.0');
          await page.keyboard.press('Escape');
          await expect(hint).toBeHidden();
        }
        await page.getByTestId('leave-latest').click();
        // Pausing follow alone doesn't create any distance from the end.
        await page.locator('.conversation-scroll').evaluate((element) => (element.scrollTop = 0));
        const latest = page.locator('.conversation-latest');
        await expect(latest).toBeVisible();
        const latestBox = (await latest.boundingBox())!;
        const raisedInfo = (await info.boundingBox())!;
        expect(raisedInfo.y + raisedInfo.height).toBeLessThanOrEqual(latestBox.y);
        await latest.click();
        await expect(latest).toHaveCount(0);
        await page.screenshot({ path: testInfo.outputPath('session-performance-position.png') });
        await page.getByTestId('hide-performance').click();
        await expect(info).toHaveCount(0);
        const padding = await page.locator('.conversation-scroll').evaluate((element) => ({
          bottom: Number.parseFloat(getComputedStyle(element).paddingBottom),
          root: Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
        }));
        expect(padding.bottom).toBeCloseTo(padding.root * 0.5, 1);
      } finally {
        await context.close();
      }
    });
  }
}

for (const theme of ['daylight', 'dark']) {
  test(`Notification and template surfaces consume semantic fields without nested glass or horizontal motion: ${theme}`, async ({
    page
  }, testInfo) => {
    await page.goto(`${fixture.url}visual-alignment.html?theme=${theme}`);
    const trigger = page.locator('.activity-center-trigger');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await trigger.click();
    await page.getByRole('tab', { name: 'Recent Runs', exact: true }).click();
    const popover = page.locator('.workbench-activity-popover');
    expect(
      await popover.evaluate((element) => {
        const { right, top } = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(right - 2, top + 2));
      })
    ).toBe(false);
    await popover.screenshot({
      path: testInfo.outputPath('recent-sessions.png'),
      animations: 'disabled'
    });
    await page.getByRole('tab', { name: 'Notifications', exact: true }).click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const panel = page.locator('.workbench-activity-panel:visible');
    await expect(panel).toBeVisible();
    await expect(panel).toHaveCSS('backdrop-filter', 'none');
    await page.evaluate(() => {
      document.documentElement.style.setProperty(
        '--mar-control-bg-color-overlay',
        'rgb(30, 45, 60)'
      );
      document.documentElement.style.setProperty('--mar-radius-surface', '13px');
      document.documentElement.style.setProperty('--mar-radius-marker', '2px');
    });
    await expect
      .poll(async () =>
        resolvedColorToHex(
          await popover.evaluate((element) => getComputedStyle(element).backgroundColor)
        )
      )
      .toBe('#1e2d3ceb');
    await expect(page.locator('.workbench-activity-popover')).toHaveCSS('border-radius', '13px');
    await expect(panel).toHaveCSS('border-radius', '13px');
    await expect(panel).toHaveCSS('overflow', 'clip');
    await expect(page.locator('.notification-unread-label')).toHaveCSS('border-radius', '2px');
    await expect(panel).toHaveCSS('opacity', '1');
    await page.screenshot({
      path: testInfo.outputPath('notification-desktop.png'),
      animations: 'disabled'
    });
    await trigger.click();
    await page.getByRole('button', { name: 'View email templates', exact: true }).click();
    const first = page.locator('.template-choice').first();
    const second = page.locator('.template-choice').nth(1);
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    const before = await second.boundingBox();
    await second.hover();
    await expect(second).toHaveCSS('transform', 'none');
    expect((await second.boundingBox())?.x).toBe(before?.x);
    await page.evaluate(() =>
      document.documentElement.style.setProperty('--mar-fill-selection', 'rgb(61, 66, 71)')
    );
    await second.click();
    await expect(second).toHaveCSS('background-color', 'rgb(61, 66, 71)');
    await second.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(second).toHaveCSS('outline-style', 'solid');
  });
}

for (const mobile of [false, true]) {
  test(`Notification long content wraps completely and remains scrollable: mobile=${mobile}`, async ({
    browser
  }, testInfo) => {
    const viewport = mobile ? { width: 320, height: 480 } : { width: 1280, height: 720 };
    const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
    try {
      const page = await context.newPage();
      await page.goto(
        `${fixture.url}visual-alignment.html?long-notification=1${mobile ? '&mobile=1&theme=daylight' : ''}`
      );
      await page.locator('.activity-center-trigger').click();
      await page.getByRole('tab', { name: 'Notifications', exact: true }).click();
      const panel = page.locator('.workbench-activity-panel:visible');
      const item = panel.locator('.workbench-notification-list > li').first();
      const title = item.locator('strong');
      const message = item.locator('small');
      await expect(message).toContainText('End of notification.');
      const expand = item.locator('.workbench-notification-expand');
      await expect(expand).toHaveAttribute('aria-expanded', 'false');
      await expand.click();
      await expect(expand).toHaveAttribute('aria-expanded', 'true');
      for (const text of [title, message]) {
        const metrics = await text.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const box = element.getBoundingClientRect();
          const lines = [...range.getClientRects()];
          return {
            lines: lines.length,
            width: box.width,
            contentWidth: range.getBoundingClientRect().width,
            allLinesInside: lines.every((line) => {
              const center = line.top + line.height / 2;
              return center >= box.top && center <= box.bottom;
            })
          };
        });
        expect(metrics.lines).toBeGreaterThan(1);
        expect(metrics.contentWidth).toBeLessThanOrEqual(metrics.width + 1);
        expect(metrics.allLinesInside).toBe(true);
      }
      const font = await message.evaluate((element) => ({
        actual: getComputedStyle(element).fontSize,
        expected: getComputedStyle(document.documentElement)
          .getPropertyValue('--mar-font-size-detail')
          .trim()
      }));
      expect(font.actual).toBe(mobile ? '12px' : font.expected);
      const messageBox = (await message.boundingBox())!;
      const time = item.locator('time');
      const timeBox = (await time.boundingBox())!;
      expect(timeBox.y).toBeGreaterThanOrEqual(messageBox.y + messageBox.height);
      const section = panel.locator('.workbench-notification-section');
      await section.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await expect(time).toBeInViewport();
      const box = (await (mobile ? section : panel).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
      await page.screenshot({
        path: testInfo.outputPath('notification-long.png'),
        animations: 'disabled'
      });
      const remove = item.locator('.workbench-notification-delete');
      await remove.scrollIntoViewIfNeeded();
      await expect(remove).toBeInViewport({ ratio: 1 });
      if (mobile) await remove.tap();
      else await remove.click();
      await expect(item).toHaveCount(0);
    } finally {
      await context.close();
    }
  });
}

test('Mobile first touch executes the action and the notification stays within the viewport', async ({
  browser
}, testInfo) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 700 },
    isMobile: true,
    hasTouch: true
  });
  try {
    const page = await context.newPage();
    await page.goto(`${fixture.url}visual-alignment.html?mobile=1`);
    await page.locator('.composer-context-button').tap();
    await expect(page.getByTestId('compact-count')).toHaveText('1');
    await page.locator('.activity-center-trigger').tap();
    const panel = page.locator('.workbench-activity-panel:visible');
    await expect(panel).toBeVisible();
    const box = await page.locator('.notification-fixture-drawer').boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(box!.y + box!.height).toBeLessThanOrEqual(700);
    await expect(panel).toHaveCSS('opacity', '1');
    await page.screenshot({
      path: testInfo.outputPath('notification-mobile.png'),
      animations: 'disabled'
    });
  } finally {
    await context.close();
  }
});
