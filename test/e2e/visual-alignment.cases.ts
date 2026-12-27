import { fixture } from './support/visual-alignment-fixture.js';
import { devices, expect, type Locator, test } from '@playwright/test';
import { resolvedColorToHex } from '../../packages/web-core/src/util/theme-palette.js';

async function expectHintChrome(hint: Locator) {
  await hint.page().evaluate(() => {
    document.documentElement.style.setProperty('--mar-ui-message-surface', '#25364940');
    document.documentElement.style.setProperty('--mar-ui-overlay-border', '#7689a1');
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
function tabLineCenter(indicator: Locator) {
  return indicator.evaluate((tab) => {
    const style = getComputedStyle(tab, '::after');
    const { left, right } = tab.getBoundingClientRect();
    return tab.getAttribute('data-drop-edge') === 'after'
      ? right - parseFloat(style.right) - parseFloat(style.borderRightWidth) / 2
      : left + parseFloat(style.left) + parseFloat(style.borderLeftWidth) / 2;
  });
}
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
for (const motion of ['no-preference', 'reduce'] as const) {
  test(`Workspace tab paints the latest intent before switching content: ${motion}`, async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion: motion });
    await page.goto(`${fixture.url}workspace-tabs.html?locale=en-US&layout=dynamic`);
    const tabs = page.getByRole('tablist').getByRole('tab');
    await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
    const firstFrame = await tabs.evaluateAll(async (buttons) => {
      (buttons[1] as HTMLElement).click();
      (buttons[2] as HTMLElement).click();
      await new Promise(requestAnimationFrame);
      return {
        active: buttons.findIndex((button) => button.getAttribute('aria-selected') === 'true'),
        highlighted: buttons.findIndex((button) =>
          button.parentElement!.classList.contains('highlighted')
        ),
        animating: buttons[2]!
          .parentElement!.getAnimations({ subtree: true })
          .some(
            (animation) =>
              animation instanceof CSSAnimation &&
              animation.animationName.includes('workspace-tab-select')
          )
      };
    });
    expect(firstFrame).toEqual({
      active: 0,
      highlighted: 2,
      animating: motion === 'no-preference'
    });
    await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'false');
  });
}

test('Workspace tab commits a pending selection before the next key command', async ({ page }) => {
  await page.goto(`${fixture.url}workspace-tabs.html?locale=en-US&layout=dynamic`);
  const tabs = page.getByRole('tablist').getByRole('tab');
  await tabs.nth(2).evaluate((button) => {
    (button as HTMLElement).click();
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', bubbles: true }));
  });
  await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');
});

test('Workspace tab keeps a completed tap when a subsequent touch is cancelled', async ({
  page
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${fixture.url}workspace-tabs.html?locale=en-US&layout=dynamic`);
  const tabs = page.getByRole('tablist').getByRole('tab');
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
  await tabs.evaluateAll((buttons) => {
    (buttons[1] as HTMLElement).click();
    for (const type of ['pointerdown', 'pointercancel']) {
      buttons[2]!.dispatchEvent(
        new PointerEvent(type, { pointerType: 'touch', button: 0, bubbles: true })
      );
    }
  });
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
});

test('Workspace tab drops a pending switch when the destination closes', async ({ page }) => {
  await page.goto(`${fixture.url}workspace-tabs.html?locale=en-US&layout=dynamic`);
  const tabs = page.getByRole('tablist').getByRole('tab');
  await tabs.nth(2).evaluate(async (button) => {
    (button as HTMLElement).click();
    button.parentElement!.querySelector<HTMLButtonElement>('.tab-close')!.click();
    for (let frame = 0; frame < 3; frame++) await new Promise(requestAnimationFrame);
  });
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.workspace-tab.highlighted')).toHaveText(/Workspace one/);
});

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
