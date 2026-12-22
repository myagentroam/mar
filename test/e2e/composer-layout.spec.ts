import { expect, test, type Locator } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture([
    'test/e2e/support/visual-alignment.html',
    'test/e2e/support/workbench-style.html'
  ]);
});
test.afterAll(async () => {
  await fixture?.close();
});
test.use({ deviceScaleFactor: 3 });

async function composerActionStyle(button: Locator) {
  return button.evaluate((element) => {
    const style = getComputedStyle(element);
    const icon = element.querySelector('[data-mar-icon]');
    return {
      width: style.width,
      height: style.height,
      radius: style.borderRadius,
      background: style.backgroundColor,
      foreground: style.color,
      border: style.border,
      opacity: style.opacity,
      icon: icon?.getAttribute('data-mar-icon'),
      iconWidth: icon && getComputedStyle(icon).width
    };
  });
}

for (const theme of ['daylight', 'dark']) {
  for (const width of [390, 1280]) {
    test(`Hosted Composer matches Workspace toolbar and actions at ${width} in ${theme}`, async ({
      page
    }, testInfo) => {
      await page.setViewportSize({ width, height: 844 });
      for (const state of ['empty-input', 'ready', 'submitting', 'interrupt', 'cancelling']) {
        await page.goto(
          `${fixture.url}visual-alignment.html?hosted=1&theme=${theme}&model-options&${state}${width < 768 ? '&mobile=1' : ''}`
        );
        const hostedToolbar = page.locator('.conversation-composer-toolbar');
        const workspaceToolbar = page.locator('.composer-toolbar');
        const stopping = state === 'interrupt' || state === 'cancelling';
        const hostedAction = hostedToolbar.locator(
          stopping ? '.conversation-stop-button' : '.conversation-send-button'
        );
        const workspaceAction = workspaceToolbar.locator(
          stopping ? '.composer-stop-button' : '.composer-send-button'
        );
        if (state === 'ready') await page.locator('.composer-input').fill('Review this change');
        await expect(hostedAction).toBeVisible();
        if (state === 'ready' || state === 'interrupt') await expect(hostedAction).toBeEnabled();
        else await expect(hostedAction).toBeDisabled();
        if (state === 'submitting') {
          await expect(hostedAction).toHaveAttribute('aria-busy', 'true');
          const status = page.locator('.composer-working');
          const color = theme === 'daylight' ? 'rgb(0, 95, 214)' : 'rgb(77, 163, 255)';
          await expect(status.getByRole('status')).toHaveText('Sending…');
          await expect(status.getByRole('status')).toHaveCSS('color', color);
          const ring = status.locator('.composer-busy-indicator');
          await expect(ring).toBeVisible();
          await expect(ring).toHaveCSS('color', color);
          await expect(hostedToolbar.getByRole('status')).toHaveCount(0);
        }
        expect(await composerActionStyle(hostedAction)).toEqual(
          await composerActionStyle(workspaceAction)
        );
        const hostedBox = (await hostedToolbar.boundingBox())!;
        const workspaceBox = (await workspaceToolbar.boundingBox())!;
        for (const toolbar of [hostedToolbar, workspaceToolbar]) {
          const bounds = (await toolbar.boundingBox())!;
          const plus = (await toolbar.locator('.mar-composer-attachment').boundingBox())!;
          const last = (await toolbar.locator('.mar-composer-action').last().boundingBox())!;
          expect(plus.x - bounds.x).toBeCloseTo(bounds.x + bounds.width - last.x - last.width, 1);
        }
        expect(hostedBox.height).toBeCloseTo(workspaceBox.height, 1);
        if (width < 768) expect(hostedBox.height).toBeCloseTo(36 + 2 * 0.18 * 16, 1);
        if (state === 'ready') {
          const model = workspaceToolbar.locator(
            '.composer-model-effort-select .mar-ui-select__field'
          );
          // The model label sizes its own trigger; spare room belongs before Send.
          const chatModel = hostedToolbar.locator('.composer-model-effort-select');
          const triggerWidth = await chatModel.evaluate((select) => {
            const slot = select.parentElement!;
            const label = getComputedStyle(slot, '::before');
            return {
              actual: select.getBoundingClientRect().width,
              intrinsic: parseFloat(label.width)
            };
          });
          expect(triggerWidth.actual).toBeCloseTo(triggerWidth.intrinsic, 0);
          const font = await model.evaluate((el) => getComputedStyle(el).fontSize);
          for (const selector of [
            '.conversation-template-trigger',
            '.conversation-model-slot .mar-ui-select__field'
          ]) {
            await expect(hostedToolbar.locator(selector)).toHaveCSS('font-size', font);
          }
        }
        const actionBox = (await hostedAction.boundingBox())!;
        const attachmentBox = (await hostedToolbar
          .locator('.conversation-icon-button')
          .boundingBox())!;
        expect(
          actionBox.y + actionBox.height / 2 - attachmentBox.y - attachmentBox.height / 2
        ).toBeCloseTo(0, 1);
        const workspaceSend = (await workspaceToolbar
          .locator('.composer-send-button')
          .boundingBox())!;
        expect(hostedBox.x + hostedBox.width - actionBox.x - actionBox.width).toBeCloseTo(
          workspaceBox.x + workspaceBox.width - workspaceSend.x - workspaceSend.width,
          1
        );
        if (state === 'ready' || state === 'interrupt') {
          await hostedToolbar.screenshot({ path: testInfo.outputPath(`hosted-${state}.png`) });
        }
      }
    });
  }
}

test('Desktop Composer grows with wrapped drafts, caps long input and shrinks on clear', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  for (const mode of [
    'hosted=1&model-options&empty-input',
    'utility-interaction&composer-layout'
  ]) {
    await page.goto(`${fixture.url}visual-alignment.html?${mode}`);
    const editor = page.locator('textarea.composer-input');
    const height = () => editor.evaluate((el) => el.clientHeight);
    await editor.fill('Short draft');
    expect(await height()).toBe(96);
    await editor.fill(Array(5).fill('Draft').join('\n'));
    expect(await height()).toBeGreaterThan(96);
    expect(await height()).toBeLessThan(192);
    const longDraft = 'Wrapped draft '.repeat(250);
    await editor.fill(longDraft);
    expect(await height()).toBe(192);
    expect(await editor.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await editor.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await editor.fill('Keep this line');
    await expect(editor).toHaveValue('Keep this line');
    expect(await height()).toBe(96);
    expect(await editor.evaluate((el) => el.scrollTop)).toBe(0);
    await editor.fill(longDraft);
    expect(await height()).toBe(192);
    await page.setViewportSize({ width: 1280, height: 600 });
    expect(await height()).toBe(150);
    await editor.fill('');
    expect(await height()).toBe(96);
    await page.setViewportSize({ width: 1280, height: 900 });
  }
});

test('Hosted Composer keeps the no-model warning and Send inside a narrow desktop column', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto(`${fixture.url}visual-alignment.html?hosted=1&no-hosted-models&locale=en-US`);
  await page.locator('.composer-shell').evaluate((shell) => {
    shell.style.width = '320px';
  });
  const toolbar = page.locator('.conversation-composer-toolbar');
  const warning = toolbar.getByText('The current environment has no available models;', {
    exact: false
  });
  const send = toolbar.getByRole('button', { name: 'Send', exact: true });
  await expect(warning).toBeVisible();
  await expect(send).toBeDisabled();
  const [toolbarBox, warningBox, sendBox] = await Promise.all([
    toolbar.boundingBox(),
    warning.boundingBox(),
    send.boundingBox()
  ]);
  expect(await warning.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
    true
  );
  expect(warningBox!.x + warningBox!.width).toBeLessThan(sendBox!.x);
  expect(sendBox!.x + sendBox!.width).toBeLessThan(toolbarBox!.x + toolbarBox!.width);
});

test('Workspace context indicator stays visible without a usage snapshot', async ({ page }) => {
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      `${fixture.url}visual-alignment.html?empty-context${width < 768 ? '&mobile=1' : ''}`
    );
    const indicator = page.locator('.composer-context-button');
    await expect(indicator).toBeVisible();
    await expect(indicator).toHaveText('0%');
    await expect(indicator).toHaveAttribute(
      'aria-label',
      'Context Window: 0 / — tokens (0%)\nGC: 0 · 0 tokens'
    );
    expect(
      await indicator.evaluate((element) => element.style.getPropertyValue('--context-usage'))
    ).toBe('0%');
  }
});

for (const [theme, activityBlue] of [
  ['daylight', [0, 95, 214]],
  ['dark', [77, 163, 255]]
] as const) {
  test(`Workspace context indicator uses activity blue and a transparent center in ${theme}`, async ({
    page
  }) => {
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        `${fixture.url}visual-alignment.html?theme=${theme}${width < 768 ? '&mobile=1' : ''}`
      );
      const indicator = page.locator('.composer-context-button');
      await expect(indicator).toBeVisible();
      await expect(indicator).toHaveText('42%');
      const ring = indicator.locator('i');
      expect(await ring.evaluate((element) => getComputedStyle(element).backgroundImage)).toContain(
        `rgb(${activityBlue.join(', ')}) 42%,`
      );
      await indicator.evaluate((element) => {
        element.style.backgroundColor = '#ff00ff';
      });
      await expect(indicator).toHaveCSS('background-color', 'rgb(255, 0, 255)');
      const screenshot = await ring.screenshot();
      const { center, arc, track } = await page.evaluate(async (png) => {
        const image = new Image();
        image.src = `data:image/png;base64,${png}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(image, 0, 0);
        const sample = (x: number) =>
          Array.from(
            ctx.getImageData(Math.floor(canvas.width * x), Math.floor(canvas.height / 2), 1, 1).data
          );
        return { center: sample(0.5), arc: sample(0.9), track: sample(0.1) };
      }, screenshot.toString('base64'));
      expect(center).toEqual([255, 0, 255, 255]);
      expect(arc).toEqual([...activityBlue, 255]);
      expect(track).not.toEqual(center);
      expect(track).not.toEqual(arc);
    }
  });
}

for (const theme of ['daylight', 'dark']) {
  test(`Composer actions have a single visible circle: ${theme}`, async ({ page }, testInfo) => {
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      for (const state of ['empty-input', 'ready', 'interrupt']) {
        await page.goto(
          `${fixture.url}visual-alignment.html?theme=${theme}&${state}${width < 768 ? '&mobile=1' : ''}`
        );
        const button = page.locator(
          state === 'interrupt' ? '.composer-stop-button' : '.composer-send-button'
        );
        await expect(button).toBeVisible();
        if (state === 'empty-input') await expect(button).toBeDisabled();
        else await expect(button).toBeEnabled();
        const style = await button.evaluate((element) => {
          const buttonStyle = getComputedStyle(element);
          const before = getComputedStyle(element, '::before');
          const after = getComputedStyle(element, '::after');
          return {
            background: buttonStyle.backgroundColor,
            radius: buttonStyle.borderRadius,
            width: element.getBoundingClientRect().width,
            height: element.getBoundingClientRect().height,
            before: before.content,
            after: after.content
          };
        });
        expect(style.before).toBe('none');
        expect(style.after).toBe('none');
        expect(style.background).not.toBe('rgba(0, 0, 0, 0)');
        expect(style.radius).toBe('50%');
        expect(style.width).toBe(style.height);
        expect(style.width).toBe(width < 768 ? 36 : 24);
        if (width < 768) {
          const edges = await button.evaluate((el) => {
            const action = el.getBoundingClientRect();
            const bar = el.closest('.mar-composer-toolbar')!;
            const toolbar = bar.getBoundingClientRect();
            const last = bar.querySelectorAll('.mar-composer-action');
            const end = last[last.length - 1]!.getBoundingClientRect();
            const inset = parseFloat(getComputedStyle(el).borderWidth);
            return [
              action.width - 2 * inset,
              action.top - toolbar.top + inset,
              toolbar.bottom - action.bottom + inset,
              toolbar.right - end.right + inset
            ];
          });
          expect(edges[0]).toBe(28);
          for (const edge of edges.slice(1)) expect(edge).toBeCloseTo(4 + 0.18 * 16, 1);
        }
        if (width >= 768) {
          const buttonBox = (await button.boundingBox())!;
          const toolbarBox = (await page.locator('.composer-toolbar').boundingBox())!;
          expect(
            toolbarBox.x + toolbarBox.width - buttonBox.x - buttonBox.width
          ).toBeGreaterThanOrEqual(12);
        }
        if (width === 390 && state === 'empty-input') {
          await page.screenshot({ path: testInfo.outputPath('empty-send-mobile.png') });
        }
        if (width === 1280 && state === 'interrupt') {
          await page.screenshot({ path: testInfo.outputPath('interrupt-desktop.png') });
        }
      }
    }
  });

  // Each independent layout uses the runner-owned page/context and releases it after the case.
  for (const width of [320, 390, 1280]) {
    for (const locale of ['en-US', 'zh-CN']) {
      for (const mode of ['workspace', 'hosted']) {
        test(`New conversations show a responsive Composer startup layout: ${theme}, ${width}, ${locale}, ${mode}`, async ({
          page
        }, testInfo) => {
          await page.setViewportSize({ width, height: 844 });
          await page.goto(
            `${fixture.url}visual-alignment.html?empty-conversation=${mode}&theme=${theme}&locale=${locale}${width < 768 ? '&mobile=1' : ''}`
          );
          const welcome = page.locator('.conversation-empty');
          const heading = welcome.locator('h2');
          await expect(heading).toHaveText(
            locale === 'zh-CN'
              ? mode === 'workspace'
                ? '我们要做什么？'
                : '有什么可以帮你？'
              : mode === 'workspace'
                ? 'What should we do?'
                : 'How can I help?'
          );
          await expect(welcome.locator('p')).not.toBeEmpty();
          const region = (await page.locator('.conversation-scroll').boundingBox())!;
          const title = (await heading.boundingBox())!;
          const titleLineHeight = await heading.evaluate((element) =>
            Number.parseFloat(getComputedStyle(element).lineHeight)
          );
          expect(title.height).toBeLessThanOrEqual(titleLineHeight + 1);
          const description = (await welcome.locator('p').boundingBox())!;
          const composerHost = (await page.locator('.composer-host').boundingBox())!;
          const composer = (await page.locator('.composer').boundingBox())!;
          if (width < 768) {
            const gap = composerHost.y - (description.y + description.height);
            expect(gap).toBeGreaterThan(0);
            expect(gap).toBeLessThanOrEqual(24);
            if (mode === 'workspace') {
              const header = (await page.locator('header').boundingBox())!;
              const availableCenter = (header.y + header.height + 844) / 2;
              const startupCenter = (title.y + composer.y + composer.height) / 2;
              expect(Math.abs(startupCenter - availableCenter)).toBeLessThan(8);
            } else {
              expect(composer.y + composer.height).toBe(844);
            }
          } else {
            const header = (await page.locator('header').boundingBox())!;
            const availableCenter = (header.y + header.height + 844) / 2;
            const startupCenter = (region.y + composerHost.y + composerHost.height) / 2;
            expect(Math.abs(startupCenter - availableCenter)).toBeLessThan(3);
            expect(composerHost.width).toBeLessThanOrEqual(800);
            expect(composerHost.x).toBeGreaterThan(0);
            await expect(page.locator('.conversation-scroll-region')).toHaveClass(/is-empty/);
          }
          expect(title.x).toBeGreaterThanOrEqual(0);
          expect(description.x + description.width).toBeLessThanOrEqual(width);
          expect(description.y + description.height).toBeLessThan(composerHost.y);
          await page.screenshot({
            path: testInfo.outputPath(`welcome-${mode}-${locale}-${width}.png`)
          });
          await page.locator('.composer-input').fill('Keep this draft');
          await page.getByRole('button', { name: 'Show first message' }).click();
          const composerLocator = page.locator('.composer-host');
          if (width >= 768) {
            const moving = await page.waitForFunction(() => {
              const host = document.querySelector('.composer-host');
              const animation = host?.getAnimations()[0];
              if (!(host instanceof HTMLElement) || animation === undefined) return false;
              animation.pause();
              animation.currentTime = 90;
              return true;
            });
            await moving.dispose();
            const during = (await composerLocator.boundingBox())!;
            expect(during.y).toBeGreaterThan(composerHost.y + 1);
            expect(during.y + during.height).toBeLessThan(844);
            await composerLocator.evaluate((element) => {
              for (const animation of element.getAnimations()) void animation.play();
            });
          } else {
            expect(
              await composerLocator.evaluate((element) => element.getAnimations().length)
            ).toBe(0);
          }
          await expect(welcome).toHaveCount(0);
          await expect(page.getByText('First message', { exact: true })).toBeVisible();
          await expect(page.locator('.conversation-scroll-region')).not.toHaveClass(/is-empty/);
          await expect(page.locator('.composer-input')).toHaveValue('Keep this draft');
          await expect
            .poll(async () => {
              const bounds = (await composerLocator.boundingBox())!;
              return bounds.y + bounds.height;
            })
            .toBe(844);
        });
      }
    }
  }

  test(`Composer startup respects reduced motion: ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    for (const mode of ['workspace', 'hosted']) {
      await page.goto(
        `${fixture.url}visual-alignment.html?empty-conversation=${mode}&theme=${theme}`
      );
      await page.getByRole('button', { name: 'Show first message' }).click();
      await expect(page.locator('.conversation-empty')).toHaveCount(0);
      expect(
        await page.locator('.composer-host').evaluate((element) => element.getAnimations().length)
      ).toBe(0);
    }
  });

  test(`Composer startup cancels motion when returning to draft: ${theme}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    await page.goto(
      `${fixture.url}visual-alignment.html?empty-conversation=workspace&theme=${theme}`
    );
    const composer = page.locator('.composer-host');
    await page.getByRole('button', { name: 'Show first message' }).click();
    await page.waitForFunction(() => {
      return document.querySelector('.composer-host')?.getAnimations().length === 1;
    });
    await page.getByRole('button', { name: 'Show empty draft' }).click();
    await expect(page.locator('.conversation-empty')).toBeVisible();
    expect(await composer.evaluate((element) => element.getAnimations().length)).toBe(0);
    const header = (await page.locator('header').boundingBox())!;
    const region = (await page.locator('.conversation-scroll').boundingBox())!;
    const host = (await composer.boundingBox())!;
    const availableCenter = (header.y + header.height + 844) / 2;
    expect(Math.abs((region.y + host.y + host.height) / 2 - availableCenter)).toBeLessThan(3);
  });

  test(`Composer reserves its exact height without a mobile seam: ${theme}`, async ({
    page
  }, testInfo) => {
    for (const width of [390, 420, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        `${fixture.url}visual-alignment.html?hosted=1&theme=${theme}${width < 768 ? '&mobile=1' : ''}`
      );
      const host = page.locator('.composer-host');
      const composer = host.locator('> .composer');
      await expect(composer).toBeVisible();
      for (const height of [313.1875, 379.3125]) {
        await composer.evaluate((element, value) => {
          element.style.height = `${value}px`;
        }, height);
        await expect
          .poll(async () => {
            const reserved = (await host.boundingBox())!.height;
            const actual = (await composer.boundingBox())!.height;
            return Math.abs(reserved - actual);
          })
          .toBeLessThan(0.02);
      }
      await composer.evaluate((element) => element.style.removeProperty('height'));
      await expect
        .poll(async () => {
          const reserved = (await host.boundingBox())!.height;
          const actual = (await composer.boundingBox())!.height;
          return Math.abs(reserved - actual);
        })
        .toBeLessThan(0.02);
      await page.screenshot({ path: testInfo.outputPath(`composer-${width}.png`) });
    }
  });

  for (const width of [390, 420, 767, 768, 1280]) {
    test.describe(`Workbench Composer at ${width}px in ${theme}`, () => {
      test.use({
        viewport: { width, height: 844 },
        isMobile: width < 768,
        hasTouch: width < 768
      });

      test('keeps the conversation and Composer aligned without a seam', async ({
        page
      }, testInfo) => {
        await page.goto(`${fixture.url}workbench-style.html?composer=1&theme=${theme}`);
        const composer = page.locator('.composer');
        await expect(page.locator('.conversation-empty')).toBeVisible();
        await expect(composer).toBeVisible();
        await expect(composer).toHaveCSS('position', 'relative');
        await expect(page.locator('.workspace-grid')).toHaveCSS('border-bottom-width', '0px');
        for (const height of [844, 560]) {
          await page.setViewportSize({ width, height });
          for (const composerHeight of [313.1875, 379.3125]) {
            await composer.evaluate((element, value) => {
              element.style.height = `${value}px`;
            }, composerHeight);
            await expect
              .poll(() =>
                composer.evaluate((element) => {
                  const actual = element.getBoundingClientRect();
                  const reserved = element.closest('.composer-host')!.getBoundingClientRect();
                  const reading = element
                    .closest('.conversation-panel')!
                    .querySelector('.conversation-scroll-region')!
                    .getBoundingClientRect();
                  return Math.max(
                    Math.abs(actual.top - reserved.top),
                    Math.abs(actual.bottom - reserved.bottom),
                    Math.abs(actual.top - reading.bottom)
                  );
                })
              )
              .toBeLessThan(0.02);
          }
        }
        await composer.evaluate((element) => element.style.removeProperty('height'));
        await page.setViewportSize({ width, height: 844 });
        await page.screenshot({ path: testInfo.outputPath('workbench-composer.png') });
      });
    });
  }
}
