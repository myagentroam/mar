import { captureScreenshot } from './support/file-tabs-rendering-fixture.js';
import { expect, test, type Page } from '@playwright/test';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
async function navigationPoint(line: import('@playwright/test').Locator, text: string) {
  return line.evaluate((element, needle) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const offset = node.textContent!.indexOf(needle);
      if (offset < 0) continue;
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + needle.length);
      const rectangle = range.getBoundingClientRect();
      return { x: rectangle.x + rectangle.width / 2, y: rectangle.y + rectangle.height / 2 };
    }
    throw new Error('Navigation token was not found');
  }, text);
}
for (const kind of ['symbol', 'file', 'markdown'] as const) {
  for (const cancelled of [false, true]) {
    test(`submodule Diff ${kind} navigation keeps its source identity (cancelled=${cancelled})`, async ({
      page
    }) => {
      const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
      let allowChanges!: () => void;
      const metadata = new Promise<void>((resolve) => (allowChanges = resolve));
      try {
        let changesRequests = 0;
        const navigationPaths: string[] = [];
        const markdownRequests: Array<{
          reference: {
            value: string;
            from: number;
            to: number;
            sourceContext: { text: string; position: number };
          };
        }> = [];
        const afterText =
          kind === 'markdown'
            ? '[guide reference][guide]\n\n[guide]: ./target.txt\n\n```md\n[code sample](./fake.txt)\n```'
            : kind === 'symbol'
              ? 'export const value = 1;'
              : 'import "./target";';
        const needle =
          kind === 'markdown' ? 'guide reference' : kind === 'symbol' ? 'value' : './target';
        const path = kind === 'markdown' ? 'docs/guide.md' : 'src/main.ts';
        const afterLines = afterText.split('\n');
        await page.route('**/api/workspaces/workspace/changes?*', async (route) => {
          changesRequests += 1;
          await metadata;
          await route.fulfill({ json: { repositoryRoot: '/workspace', repositories: [] } });
        });
        await page.route('**/api/workspaces/workspace/changes/diff?*', (route) =>
          route.fulfill({
            json: {
              diff: {
                binary: false,
                text: `@@ -1 +1,${afterLines.length} @@\n-before\n+${afterLines.join('\n+')}`,
                afterText
              }
            }
          })
        );
        await page.route('**/api/workspaces/workspace/files/read?*', (route) =>
          route.fulfill({
            json: {
              file: {
                encoding: 'utf-8',
                content: afterText,
                size: afterText.length,
                revision: 'r1',
                nextOffset: null
              }
            }
          })
        );
        await page.route('**/api/workspaces/workspace/symbols/definition*', (route) => {
          const request = route.request();
          if (kind === 'markdown' && request.method() === 'POST')
            markdownRequests.push(request.postDataJSON());
          navigationPaths.push(
            request.method() === 'POST'
              ? (request.postDataJSON() as { path: string }).path
              : new URL(request.url()).searchParams.get('path')!
          );
          return route.fulfill({
            json: {
              definition: {
                state: 'READY',
                targets: [],
                references: [],
                paths: [],
                truncated: false
              }
            }
          });
        });
        const parameters = new URLSearchParams({
          'submodule-source': '1',
          'submodule-navigation': '1',
          'standalone-submodule': '1',
          standaloneFile: '1',
          nodeId: 'node',
          workspaceId: 'workspace',
          fileTabKind: 'WORKTREE_DIFF',
          repositoryPath: 'packages/child',
          path
        });
        await page.goto(`${fixture.url}file-tabs.html?${parameters}`);
        if (cancelled) {
          await page.locator('#open-other-source').click();
          await expect(page.locator('.cm-content')).toBeVisible();
        }
        await page
          .locator('#open-standalone-submodule')
          .evaluate((button: HTMLButtonElement) => button.click());
        const frame = page.locator('.workspace-file-page-frame:visible');
        if (kind === 'markdown') {
          const sample = frame
            .locator('[data-diff-line-content]')
            .filter({ hasText: './fake.txt' });
          const point = await navigationPoint(sample, './fake.txt');
          await page.keyboard.down('Control');
          await page.mouse.move(point.x, point.y);
          await expect(frame.locator('.diff-code-navigation-target')).toHaveCount(0);
          await page.mouse.click(point.x, point.y);
          await page.keyboard.up('Control');
          expect(changesRequests).toBe(0);
        }
        const line = frame.locator('[data-diff-line-content]').filter({ hasText: afterLines[0]! });
        await expect(line).toBeVisible();
        const point = await line.evaluate((element, text) => {
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
            const offset = node.textContent!.indexOf(text);
            if (offset < 0) continue;
            const range = document.createRange();
            range.setStart(node, offset);
            range.setEnd(node, offset + text.length);
            const rectangle = range.getBoundingClientRect();
            return { x: rectangle.x + rectangle.width / 2, y: rectangle.y + rectangle.height / 2 };
          }
          throw new Error('Navigation token was not found');
        }, needle);
        await page.keyboard.down('Control');
        await page.mouse.click(point.x, point.y);
        await page.keyboard.up('Control');
        await expect.poll(() => changesRequests).toBe(1);
        if (cancelled) {
          await page.getByRole('tab', { name: 'other.ts', exact: true }).click();
          await expect(frame.locator('.cm-content')).toBeVisible();
          await expect(
            page.locator('.workspace-file-tab-activate[aria-selected="true"]')
          ).toContainText('other.ts');
        }
        const metadataResponse = page.waitForResponse('**/api/workspaces/workspace/changes?*');
        allowChanges();
        await (await metadataResponse).finished();
        if (cancelled) {
          await page.evaluate(
            () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
          );
          expect(navigationPaths).toEqual([]);
          await expect(
            page.locator('.workspace-file-tab-activate[aria-selected="true"]')
          ).toContainText('other.ts');
        } else {
          await expect.poll(() => navigationPaths.length).toBeGreaterThan(0);
          expect(navigationPaths.every((source) => source === `packages/child/${path}`)).toBe(true);
          if (kind === 'markdown') {
            expect(markdownRequests).toHaveLength(1);
            const { reference } = markdownRequests[0]!;
            const { text, position } = reference.sourceContext;
            expect(text).toBe(afterText);
            expect(reference.value).toBe('./target.txt');
            expect(position).toBeGreaterThanOrEqual(reference.from);
            expect(position).toBeLessThan(reference.to);
            expect(text.slice(reference.from, reference.to)).toBe(afterLines[0]);
          }
        }
      } finally {
        allowChanges();
        await fixture.close();
      }
    });
  }
}
test('closing a background file tab preserves the pending foreground code navigation', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
  const reply = Promise.withResolvers<void>();
  try {
    await page.route('**/api/workspaces/workspace/files/read?*', (route) => {
      const path = new URL(route.request().url()).searchParams.get('path');
      const content = path === 'source.ts' ? 'import "./target";' : 'export {};';
      return route.fulfill({
        json: {
          file: {
            encoding: 'utf-8',
            content,
            size: content.length,
            revision: 'r1',
            nextOffset: null
          }
        }
      });
    });
    const endpoint = '**/api/workspaces/workspace/symbols/definition';
    await page.route(endpoint, async (route) => {
      await reply.promise;
      await route.fulfill({
        json: {
          definition: {
            state: 'READY',
            targets: [],
            paths: [{ path: 'target.ts', line: 1 }],
            truncated: false
          }
        }
      });
    });
    await page.goto(`${fixture.url}file-tabs.html?navigation-ownership`);
    await page.getByRole('button', { name: 'Open navigation fixture tabs' }).click();
    const tab = (name: string) => page.getByRole('tab', { name, exact: true });
    await expect(tab('source.ts')).toHaveAttribute('aria-selected', 'true');

    const sourceLine = page.locator('.workspace-file-page-frame:visible .cm-line').filter({
      hasText: 'import "./target";'
    });
    await page.keyboard.down('Control');
    await sourceLine.hover({ position: { x: 95, y: 8 } });
    const symbol = sourceLine.locator('.cm-code-navigation-target');
    await expect(symbol).toHaveText('./target');
    const request = page.waitForRequest(endpoint);
    await symbol.click();
    await page.keyboard.up('Control');
    expect((await request).postDataJSON()).toMatchObject({ path: 'source.ts' });

    await tab('background.ts').locator('..').locator('.workspace-file-tab-close').click();
    await expect(page.getByRole('tablist')).toHaveCount(0);
    await expect(page.locator('.file-preview-header h2')).toHaveText('source.ts');
    await expect(page.locator('.workspace-file-tabs:focus-within')).toBeVisible();
    reply.resolve();
    await expect(tab('target.ts')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.workspace-file-page-frame:visible .cm-line')).toHaveText(
      'export {};'
    );
    const marker = await page.locator('.cm-editor:visible').evaluate((editor) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--mar-text-muted)';
      editor.appendChild(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    await expect(page.locator('.cm-code-navigation-destination:visible')).toHaveCSS(
      'box-shadow',
      `${marker} 3px 0px 0px 0px inset`
    );
  } finally {
    reply.resolve();
    await fixture.close();
  }
});
for (const [entry, input] of [
  ['Files', 'keyboard'],
  ['Files', 'pointer'],
  ['Git Diff', 'keyboard'],
  ['Git Diff', 'pointer']
] as const) {
  test(`Opening from ${entry} by ${input} focuses the file page without flashing the dialog outline`, async ({
    page
  }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
    try {
      await page.route('**/api/workspaces/workspace/changes?*', (route) =>
        route.fulfill({
          json: {
            repositories: [
              {
                repositoryPath: '',
                repositoryName: 'project',
                source: 'ROOT',
                changes: [
                  {
                    path: 'src/first.ts',
                    state: 'UNSTAGED',
                    change: 'MODIFIED',
                    diffAvailable: true
                  }
                ]
              }
            ]
          }
        })
      );
      await page.route('**/api/workspaces/workspace/changes/diff?*', (route) =>
        route.fulfill({ json: { diff: { binary: false, text: '@@ -1 +1 @@\n-before\n+after' } } })
      );
      await page.route('**/api/workspaces/workspace/files/read?*', (route) =>
        route.fulfill({
          json: {
            file: { encoding: 'utf-8', size: 4, content: 'file', nextOffset: null, revision: 'r1' }
          }
        })
      );
      await page.goto(`${fixture.url}file-tabs.html?diff-navigation=1&submodule-source=1`);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const pausedEntrance = await page.addStyleTag({
        content: `
          .mar-ui-dialog-overlay[open]:not([data-closing]) {
            animation-delay: -75ms !important;
            animation-play-state: paused !important;
          }
        `
      });
      if (entry === 'Git Diff') await page.getByRole('tab', { name: 'Git Changes' }).click();
      const opener = page.getByRole('button', {
        name: entry === 'Git Diff' ? 'View diff for src/first.ts' : 'Open source through Files'
      });
      if (input === 'keyboard') {
        await opener.focus();
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        await expect(opener).toBeFocused();
        await page.keyboard.press('Enter');
      } else await opener.click();
      const dialog = page.locator('.file-preview-surface');
      const overlay = page.locator('.mar-ui-dialog-overlay[open]').filter({ has: dialog });
      await expect(overlay).toHaveCSS('animation-play-state', 'paused');
      await expect(dialog).toHaveCSS('outline-style', 'none');
      await expect(dialog.locator('.workspace-file-page-frame')).toBeFocused();
      const tab = dialog.getByRole('button', { name: 'Close file window', exact: true });
      await tab.focus();
      if (input === 'keyboard') {
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
      }
      await expect(tab).toBeFocused();
      if (input === 'keyboard') {
        expect(
          await tab.evaluate((element) => {
            const { outlineStyle, outlineWidth } = getComputedStyle(element);
            return (
              element.matches(':focus-visible') &&
              outlineStyle !== 'none' &&
              Number.parseFloat(outlineWidth) > 0
            );
          })
        ).toBe(true);
      }
      const finishedEntrance = await overlay.evaluate(async (element) => {
        const paused = element
          .getAnimations()
          .filter((animation) => animation.playState === 'paused');
        paused.forEach((animation) => animation.finish());
        await Promise.all(paused.map((animation) => animation.finished));
        return paused.length > 0;
      });
      expect(finishedEntrance).toBe(true);
      await expect(tab).toBeFocused();
      await pausedEntrance.evaluate((style) => (style as HTMLStyleElement).remove());
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(opener).toBeFocused();
    } finally {
      await fixture.close();
    }
  });
}
for (const kind of ['worktree', 'history']) {
  test(`Git format preview restores actual focus when reopening ${kind}`, async ({ page }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
    let popup: Page | undefined;
    try {
      await page.context().route('**/api/workspaces/workspace/**/content?*', (route) =>
        route.fulfill({
          headers: { 'x-mar-image-resized': '0' },
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="2000"><rect width="1200" height="2000" fill="navy"/></svg>'
        })
      );
      await page.goto(`${fixture.url}file-tabs.html?format-focus-launcher=${kind}`);
      const popupPromise = page.waitForEvent('popup');
      await page.getByRole('button', { name: 'Open Git format preview window' }).click();
      popup = await popupPromise;
      await popup.waitForLoadState('domcontentloaded');
      const source = popup.locator('#git-format-source');
      const frame = popup.locator('.workspace-file-page-frame:visible');
      await source.click();
      await expect(source).toHaveAttribute('data-completed-opens', '1');
      await expect(frame).toBeFocused();
      await expect(frame.locator('img')).toBeVisible();
      await expect
        .poll(() => frame.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
        .toBe(1200);
      const originalFrame = await frame.elementHandle();
      await expect(popup.getByRole('tablist')).toHaveCount(0);
      const tabs = popup.locator('.workspace-file-tab-panel');
      await expect(tabs).toHaveCount(1);
      const originalTab = await tabs.first().elementHandle();
      await source.focus();
      await expect(source).toBeFocused();
      await popup.keyboard.press('Enter');
      await expect(source).toHaveAttribute('data-completed-opens', '2');
      await expect(frame).toBeFocused();
      await expect(tabs).toHaveCount(1);
      await expect(tabs.first()).toBeVisible();
      expect(
        await tabs.first().evaluate((element, original) => element === original, originalTab)
      ).toBe(true);
      expect(await frame.evaluate((element, original) => element === original, originalFrame)).toBe(
        true
      );
      await expect(frame.locator('img')).toBeVisible();
      expect(popup.isClosed()).toBe(false);
      const popupClosed = popup.waitForEvent('close');
      const closeShortcut = popup.keyboard.press('Alt+w').then(
        () => undefined,
        (error: unknown) => error
      );
      await popupClosed;
      const closeError = await closeShortcut;
      if (closeError !== undefined && !popup.isClosed()) throw closeError;
      expect(popup.isClosed()).toBe(true);
    } finally {
      if (popup && !popup.isClosed()) await popup.close();
      await fixture.close();
    }
  });
}
test('File preview overlay stays bounded, modal, and stable across viewport changes', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.setViewportSize({ width: 1920, height: 1200 });
    await page.goto(`${fixture.url}file-tabs.html`);
    const surface = page.locator('.file-preview-surface.mar-ui-dialog');
    const dialog = page.getByRole('dialog');
    const tabs = page.getByRole('tab');
    await expect(surface).toBeVisible();
    await expect(dialog).toHaveCount(1);
    await expect(page.getByRole('region', { name: 'File preview tabs' })).toBeVisible();
    await expect(page.locator('.workspace-file-tabs')).not.toHaveAttribute('role', 'dialog');
    await expect(page.locator('html')).not.toHaveClass(/file-preview-open/);
    await expect(page.locator('body')).not.toHaveClass(/file-preview-open/);

    const expectBounds = async (expected: {
      x: number;
      y: number;
      width: number;
      height: number;
    }) => {
      await expect
        .poll(async () => {
          const bounds = await surface.boundingBox();
          return bounds === null
            ? null
            : {
                x: Math.round(bounds.x),
                y: Math.round(bounds.y),
                width: Math.round(bounds.width),
                height: Math.round(bounds.height)
              };
        })
        .toEqual(expected);
    };
    const expectFlushChrome = async () => {
      await expect
        .poll(() =>
          surface.evaluate((element) => {
            const outer = element.getBoundingClientRect();
            const inner = element.querySelector('.workspace-file-tabs')!.getBoundingClientRect();
            const style = getComputedStyle(element);
            return [
              inner.left - outer.left - parseFloat(style.borderLeftWidth),
              inner.top - outer.top - parseFloat(style.borderTopWidth),
              outer.right - inner.right - parseFloat(style.borderRightWidth),
              outer.bottom - inner.bottom - parseFloat(style.borderBottomWidth)
            ].map(Math.round);
          })
        )
        .toEqual([0, 0, 0, 0]);
      const content = page.locator('.workspace-file-page-frame-content:visible');
      for (const side of ['top', 'right', 'bottom', 'left']) {
        await expect(content).toHaveCSS(`padding-${side}`, '0px');
      }
    };

    await expectBounds({ x: 240, y: 120, width: 1440, height: 960 });
    await expectFlushChrome();
    await captureScreenshot(page, 'file-preview-overlay-1920x1200.png');
    await page.getByRole('button', { name: 'Finish loading', exact: true }).click();
    await page.getByText('Content of Long project file-1.txt', { exact: true }).click();
    await expect(surface).toBeVisible();
    await page.mouse.move(300, 300);
    await page.mouse.down();
    await page.mouse.move(12, 12);
    await page.mouse.up();
    await expect(surface).toBeVisible();
    await page.evaluate(() => {
      document.documentElement.dataset.fileTabsCloseAllowed = 'false';
    });
    await page.mouse.click(12, 12);
    await expect(surface).toBeVisible();
    await expect(tabs).toHaveCount(12);
    await page.evaluate(() => {
      document.documentElement.dataset.fileTabsCloseAllowed = 'true';
    });
    await page.mouse.click(12, 12);
    await expect(surface).toHaveCount(0);
    await expect(page.getByText('Files closed')).toBeVisible();
    await page.getByRole('button', { name: 'Reopen file previews' }).click();
    await expect(surface).toBeVisible();
    await expect(tabs).toHaveCount(12);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expectBounds({ x: 16, y: 16, width: 1248, height: 768 });
    await expectFlushChrome();
    await expect(tabs).toHaveCount(12);
    await captureScreenshot(page, 'file-preview-overlay-1280x800.png');
    await page.setViewportSize({ width: 390, height: 844 });
    await expectBounds({ x: 0, y: 0, width: 390, height: 844 });
    await expectFlushChrome();
    await expect(tabs).toHaveCount(12);
    await captureScreenshot(page, 'file-preview-overlay-390x844.png');

    const background = page.locator('#file-tabs-background-action');
    await background.evaluate((button) => button.focus());
    await expect(background).not.toBeFocused();
    await tabs.first().focus();
    for (const key of ['Tab', 'Shift+Tab']) {
      let contentStops = 0;
      for (let index = 0; index < 30; index += 1) {
        await page.keyboard.press(key);
        // Native modality can include the dialog itself or a browser-chrome stop, but not background controls.
        const focus = await dialog.evaluate((element) => {
          const active = document.activeElement;
          if (active === document.body) return 'browser';
          if (active === element) return 'dialog';
          return element.contains(active) ? 'content' : 'outside';
        });
        expect(focus).not.toBe('outside');
        if (focus === 'content') contentStops++;
      }
      expect(contentStops).toBeGreaterThan(1);
    }
    await tabs.first().focus();

    await page.evaluate(() => {
      document.documentElement.dataset.fileTabsCloseAllowed = 'false';
    });
    await page.keyboard.press('Alt+w');
    await expect(tabs).toHaveCount(12);
    await expect(surface).toBeVisible();

    await page.evaluate(() => {
      document.documentElement.dataset.fileTabsCloseAllowed = 'true';
    });
    await page.keyboard.press('Alt+w');
    await expect(tabs).toHaveCount(11);
    await expect(surface).toBeVisible();

    await page.evaluate(() => {
      document.documentElement.dataset.fileTabsCloseAllowed = 'false';
    });
    await page.keyboard.press('Escape');
    await expect(surface).toBeVisible();
    await expect(tabs).toHaveCount(11);

    await page.evaluate(() => {
      document.documentElement.dataset.fileTabsCloseAllowed = 'true';
    });
    await page.keyboard.press('Escape');
    await expect(page.getByText('Files closed')).toBeVisible();
    await expect(surface).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveClass(/file-preview-open/);
    await expect(page.locator('body')).not.toHaveClass(/file-preview-open/);
  } finally {
    await fixture.close();
  }
});
for (const [width, action] of [
  [1280, 'Escape'],
  [1280, 'mask'],
  [390, 'button'],
  [390, 'last-tab'],
  [390, 'back']
] as const) {
  test(`File preview finishes its exit before releasing tabs: ${action} at ${width}px`, async ({
    page
  }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
    try {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.goto(`${fixture.url}file-tabs.html`);
      const surface = page.locator('.file-preview-surface.mar-ui-dialog');
      const overlay = page.locator('.mar-ui-dialog-overlay').filter({ has: surface });
      await expect(surface).toBeVisible();
      if (action === 'last-tab') {
        for (let index = 0; index < 11; index += 1) {
          await page.locator('.workspace-file-tab-close').first().click();
        }
        await expect(page.getByRole('tab')).toHaveCount(0);
        await expect(
          page.locator('.workspace-file-single-close .workspace-file-window-close')
        ).toBeVisible();
      }
      await expect
        .poll(() => overlay.evaluate((element) => element.getAnimations().length))
        .toBe(0);
      if (action === 'back') {
        const baseHistoryLength = Number(
          await page.locator('html').getAttribute('data-file-tabs-base-history-length')
        );
        await expect
          .poll(() =>
            page.evaluate(() =>
              Object.hasOwn(
                (window.history.state as Record<string, unknown> | null) ?? {},
                '__marTemporaryLayer'
              )
            )
          )
          .toBe(true);
        await expect
          .poll(() => page.evaluate(() => window.history.length))
          .toBe(baseHistoryLength + 1);
      }
      await overlay.evaluate((element) => {
        let exitAnimation: Animation | undefined;
        let exitStartedAt: number | null = null;
        element.addEventListener('animationstart', (event) => {
          if (!(event instanceof AnimationEvent) || event.target !== element) return;
          const state = document.documentElement.dataset;
          state.fileTabsExitCount = String(
            element.querySelectorAll('.workspace-file-tab-panel').length
          );
          state.fileTabsExitInert = String(
            element.querySelector('.workspace-file-tabs')?.hasAttribute('inert')
          );
          exitAnimation = element
            .getAnimations()
            .find(
              (animation) =>
                animation.effect instanceof KeyframeEffect && animation.effect.target === element
            );
          const now = document.timeline.currentTime;
          exitStartedAt = typeof now === 'number' ? now : null;
          state.fileTabsExitAnimationName = event.animationName;
          state.fileTabsExitStartElapsedTime = String(event.elapsedTime);
          state.fileTabsExitStartTimelineTime = String(now);
          state.fileTabsExitAnimationStartTime = String(exitAnimation?.startTime ?? null);
          state.fileTabsExitAnimationDuration = String(
            exitAnimation?.effect?.getComputedTiming().duration ?? null
          );
          state.fileTabsExitAnimationDelay = String(
            exitAnimation?.effect?.getTiming().delay ?? null
          );
          state.fileTabsExitAnimationCurrentTime = String(exitAnimation?.currentTime ?? null);
          void exitAnimation?.finished.then(
            () => {
              state.fileTabsExitEnded = 'true';
            },
            () => {
              state.fileTabsExitCancelled = 'true';
            }
          );
        });
        element.addEventListener('animationcancel', (event) => {
          if (!(event instanceof AnimationEvent) || event.target !== element) return;
          const state = document.documentElement.dataset;
          const now = document.timeline.currentTime;
          state.fileTabsExitCancelled = 'true';
          state.fileTabsExitCancelName = event.animationName;
          state.fileTabsExitCancelElapsedTime = String(event.elapsedTime);
          state.fileTabsExitCancelTimelineTime = String(now);
          state.fileTabsExitCancelTimelineDelta = String(
            typeof now === 'number' && exitStartedAt !== null ? now - exitStartedAt : null
          );
          state.fileTabsExitCancelAnimationStartTime = String(exitAnimation?.startTime ?? null);
          state.fileTabsExitCancelAnimationCurrentTime = String(exitAnimation?.currentTime ?? null);
          state.fileTabsExitCancelAnimationDuration = String(
            exitAnimation?.effect?.getComputedTiming().duration ?? null
          );
          state.fileTabsExitCancelTarget = 'overlay';
        });
        element.addEventListener('animationend', (event) => {
          if (event.target === element) document.documentElement.dataset.fileTabsExitEnded = 'true';
        });
      });
      if (action === 'mask') {
        await page.evaluate(() => {
          document.documentElement.dataset.fileTabsCloseAllowed = 'false';
        });
        await page.locator('.mar-ui-dialog-overlay[open]').click({ position: { x: 4, y: 4 } });
        await expect(page.getByRole('tab')).toHaveCount(12);
        await expect(surface).toBeVisible();
        await page.evaluate(() => {
          document.documentElement.dataset.fileTabsCloseAllowed = 'true';
        });
        await page.locator('.mar-ui-dialog-overlay[open]').click({ position: { x: 4, y: 4 } });
      } else if (action === 'Escape') await page.keyboard.press('Escape');
      else if (action === 'back') await page.evaluate(() => window.history.back());
      else if (action === 'last-tab') await page.keyboard.press('Alt+w');
      else await page.locator('.workspace-file-window-close').click();
      await expect(page.getByText('Files closed')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute(
        'data-file-tabs-exit-count',
        action === 'last-tab' ? '1' : '12'
      );
      await expect(page.locator('html')).toHaveAttribute('data-file-tabs-exit-inert', 'true');
      await expect(page.locator('html')).toHaveAttribute('data-file-tabs-exit-ended', 'true');
      await expect(surface).toHaveCount(0);
      await expect(overlay).toHaveCount(0);
      await page.locator('#reopen-file-tabs').click();
      await expect(page.getByRole('tab')).toHaveCount(12);
      await expect(page.locator('.workspace-file-tabs')).not.toHaveAttribute('inert');
    } finally {
      await fixture.close();
    }
  });
}
test('Window presentation remains full-screen without a Dialog', async ({ page }) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${fixture.url}file-tabs.html?presentation=window`);
    const windowSurface = page.locator('.workspace-file-tabs');
    await expect(windowSurface).toHaveAttribute('role', 'region');
    await expect(page.locator('.mar-ui-dialog-overlay[open]')).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('html')).toHaveClass(/file-preview-open/);
    await expect(page.locator('body')).toHaveClass(/file-preview-open/);
    await expect(page.locator('html')).toHaveCSS('overflow', 'hidden');
    await expect(page.locator('body')).toHaveCSS('overflow', 'hidden');

    const expectWindowBounds = async (width: number, height: number) => {
      const bounds = await windowSurface.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeCloseTo(0, 0);
      expect(bounds!.y).toBeCloseTo(0, 0);
      expect(bounds!.width).toBeCloseTo(width, 0);
      expect(bounds!.height).toBeCloseTo(height, 0);
    };
    await expectWindowBounds(1280, 800);
    await captureScreenshot(page, 'file-preview-window-1280x800.png');
    await page.setViewportSize({ width: 390, height: 844 });
    await expectWindowBounds(390, 844);
    await expect(page.getByRole('tab')).toHaveCount(12);

    await page.keyboard.press('Escape');
    await expect(page.getByText('Files closed')).toBeVisible();
    await expect(windowSurface).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveClass(/file-preview-open/);
    await expect(page.locator('body')).not.toHaveClass(/file-preview-open/);
  } finally {
    await fixture.close();
  }
});
test('Empty window locks document scrolling until it is unmounted', async ({ page }) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/empty-file-window.html');
  try {
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    await page.goto(`${fixture.url}empty-file-window.html`);
    for (const target of ['html', 'body']) {
      await expect(page.locator(target)).toHaveClass(/file-preview-open/);
      await expect(page.locator(target)).toHaveCSS('overflow', 'hidden');
    }
    await page.locator('#unmount-empty-window').evaluate((button: HTMLElement) => button.click());
    for (const target of ['html', 'body']) {
      await expect(page.locator(target)).not.toHaveClass(/file-preview-open/);
      await expect(page.locator(target)).not.toHaveCSS('overflow', 'hidden');
    }
    expect(requests.some((url) => url.includes('file-preview.css'))).toBe(false);
  } finally {
    await fixture.close();
  }
});
test('Mobile Back closes one preview layer and restores its history state', async ({ page }) => {
  const fixture = await startCustomThemeFixture();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${fixture.url}file-tabs.html`);
    const baseState = await page.locator('html').getAttribute('data-file-tabs-base-history-state');
    const baseHistoryLength = Number(
      await page.locator('html').getAttribute('data-file-tabs-base-history-length')
    );
    const expectOneLayer = async () => {
      await expect
        .poll(() =>
          page.evaluate(() =>
            Object.hasOwn(
              (window.history.state as Record<string, unknown> | null) ?? {},
              '__marTemporaryLayer'
            )
          )
        )
        .toBe(true);
      expect(await page.evaluate(() => window.history.length)).toBe(baseHistoryLength + 1);
    };
    const expectRestoredHistory = async () => {
      await expect
        .poll(() => page.evaluate(() => JSON.stringify(window.history.state ?? null)))
        .toBe(baseState);
      expect(
        await page.evaluate(() =>
          Object.hasOwn(
            (window.history.state as Record<string, unknown> | null) ?? {},
            '__marTemporaryLayer'
          )
        )
      ).toBe(false);
    };

    await expect(page.getByRole('dialog')).toBeVisible();
    await expectOneLayer();
    await page.evaluate(() => window.history.back());
    await expect(page.getByText('Files closed')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expectRestoredHistory();

    await page.getByRole('button', { name: 'Reopen file previews' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByRole('tab')).toHaveCount(12);
    await expectOneLayer();
    await page.evaluate(() => window.history.back());
    await expect(page.getByText('Files closed')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expectRestoredHistory();
  } finally {
    await fixture.close();
  }
});
for (const [member, path, source, token] of [
  [
    'markdown link',
    'docs/guide.md',
    '[guide](./target.txt)\n\nGuide prose words.\n\n[example label][sample]\n\n```md\n[sample]: ./example.txt\n```\n',
    'guide'
  ],
  ['plain text', 'notes.txt', 'guide target prose\n', 'guide'],
  ['absolute TypeScript import', 'src/absolute.ts', 'import "/assets/config.js";\n', 'config']
] as const) {
  test(`Code navigation only offers targets on ${member} source lines`, async ({ page }) => {
    const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
    const requests: string[] = [];
    let truncatedResponse = false;
    try {
      await page.route('**/api/workspaces/workspace/files/read?*', (route) => {
        const requested = new URL(route.request().url()).searchParams.get('path');
        const content = requested === path ? source : 'export {};';
        return route.fulfill({
          json: {
            file: {
              encoding: 'utf-8',
              content,
              size: content.length,
              revision: 'r1',
              nextOffset: null
            }
          }
        });
      });
      await page.route('**/api/workspaces/workspace/symbols/definition*', (route) => {
        requests.push(route.request().method());
        return route.fulfill({
          json: {
            definition: {
              state: 'READY',
              targets: [],
              references: [],
              paths: truncatedResponse ? [{ path: 'docs/target.txt', line: 1, kind: 'file' }] : [],
              truncated: truncatedResponse
            }
          }
        });
      });
      await page.goto(
        `${fixture.url}file-tabs.html?navigation-ownership&navigation-any-file=${encodeURIComponent(path)}`
      );
      await page.locator('#open-navigation-path').click();
      const frame = page.locator('.workspace-file-page-frame:visible');
      if (path.endsWith('.md')) {
        await expect(frame.getByRole('link', { name: 'guide', exact: true })).toBeVisible();
        await frame.getByRole('button', { name: 'Edit file', exact: true }).click();
      }
      const line = frame.locator('.cm-line').filter({ hasText: token });
      await expect(line.first()).toBeVisible();
      if (path.endsWith('.md')) {
        const link = frame.locator('.cm-line').filter({ hasText: '[guide](./target.txt)' });
        const linkPoint = await navigationPoint(link, './target.txt');
        await page.keyboard.down('Control');
        await page.mouse.move(linkPoint.x, linkPoint.y);
        await expect(frame.locator('.cm-code-navigation-target')).toHaveText('./target.txt');
        await page.mouse.click(linkPoint.x, linkPoint.y);
        await page.keyboard.up('Control');
        await expect.poll(() => requests).toEqual(['POST']);

        // Labels, prose and reference definitions in code are not file targets.
        requests.splice(0);
        for (const [row, token] of [
          ['[guide](./target.txt)', 'guide'],
          ['Guide prose words.', 'prose'],
          ['[example label][sample]', 'example label']
        ] as const) {
          const textLine = frame.locator('.cm-line').filter({ hasText: row });
          const point = await navigationPoint(textLine, token);
          await page.keyboard.down('Control');
          await page.mouse.move(point.x, point.y);
          await expect(frame.locator('.cm-code-navigation-target')).toHaveCount(0);
          await page.mouse.click(point.x, point.y);
          await page.keyboard.up('Control');
          expect(requests).toEqual([]);
        }

        // An incomplete response does not auto-open its only visible result.
        truncatedResponse = true;
        await page.keyboard.down('Control');
        await page.mouse.click(linkPoint.x, linkPoint.y);
        await page.keyboard.up('Control');
        await expect(
          frame.getByText(
            'The navigation result limit was reached. Matches may have been omitted.',
            { exact: true }
          )
        ).toBeVisible();
        const candidate = frame.getByRole('option', { name: /docs\/target\.txt/ });
        await expect(candidate).toBeVisible();
        await candidate.click();
        await expect(page.getByRole('tab', { name: /target\.txt/ })).toHaveAttribute(
          'aria-selected',
          'true'
        );
      } else {
        const wordPoint = await navigationPoint(line.first(), token);
        await page.keyboard.down('Control');
        await page.mouse.move(wordPoint.x, wordPoint.y);
        await expect(frame.locator('.cm-code-navigation-target')).toHaveCount(0);
        await page.mouse.click(wordPoint.x, wordPoint.y);
        await page.keyboard.up('Control');
        await expect(frame.locator('.file-navigation-dropdown')).toHaveCount(0);
        await expect(frame.locator('.cm-code-navigation-destination')).toHaveCount(0);
        expect(requests).toEqual([]);
      }
    } finally {
      await fixture.close();
    }
  });
}
test('code navigation refreshes available candidates silently and confirms an empty result', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
  const staleEmpty = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  let requests = 0;
  try {
    await page.route('**/api/workspaces/workspace/files/read?*', (route) =>
      route.fulfill({
        json: {
          file: {
            encoding: 'utf-8',
            content: 'findThing();',
            size: 12,
            revision: 'r1',
            nextOffset: null
          }
        }
      })
    );
    await page.route('**/api/workspaces/workspace/symbols/definition?*', async (route) => {
      const attempt = ++requests;
      if (attempt === 2) await staleEmpty.promise;
      if (attempt >= 3) await refresh.promise;
      await route.fulfill({
        json: {
          definition: {
            state: attempt < 3 ? 'STALE' : 'READY',
            targets: attempt === 1 ? [{ path: 'deleted.ts', line: 1, kind: 'function' }] : [],
            truncated: attempt === 2
          }
        }
      });
    });
    await page.goto(
      `${fixture.url}file-tabs.html?navigation-ownership&navigation-any-file=source.ts`
    );
    await page.locator('#open-navigation-path').click();
    const frame = page.locator('.workspace-file-page-frame:visible');
    const line = frame.locator('.cm-line').filter({ hasText: 'findThing();' });
    await expect(line).toBeVisible();
    const point = await navigationPoint(line, 'findThing');
    await page.keyboard.down('Control');
    await page.mouse.move(point.x, point.y);
    await expect(frame.locator('.cm-code-navigation-target')).toHaveText('findThing');
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up('Control');
    const target = frame.getByRole('option', { name: /deleted\.ts/ });
    await expect(target).toBeVisible();
    await expect(target).toBeEnabled();
    const status = frame.locator('.file-navigation-dropdown').getByRole('status');
    await expect(status).toBeEmpty();
    await expect(
      frame.getByText('The navigation result limit was reached.', { exact: false })
    ).toHaveCount(0);
    const empty = frame.getByText('No matching symbols found', { exact: true });
    const searching = frame.getByText('Searching for navigation targets…', { exact: true });
    await expect(empty).toHaveCount(0);
    staleEmpty.resolve();
    await expect(target).toHaveCount(0);
    await expect(searching).toBeVisible();
    await expect(status).toHaveText('Searching for navigation targets…');
    await expect(empty).toHaveCount(0);
    refresh.resolve();
    await expect(empty).toBeVisible();
    await expect(status).toHaveText('No matching symbols found');
    await expect(searching).toHaveCount(0);
    expect(requests).toBe(3);
  } finally {
    staleEmpty.resolve();
    refresh.resolve();
    await fixture.close();
  }
});
test('long UTF-8 source lines submit one bounded window that still contains the link', async ({
  page
}) => {
  const fixture = await startCustomThemeFixture('test/e2e/support/file-tabs.html');
  const bodies: Array<{
    path: string;
    reference: {
      value: string;
      sourceContext: { text: string; position: number; from?: number; to?: number };
    };
  }> = [];
  try {
    // The link stays in the first 8 KiB of the line; the line itself is far
    // larger, so the editor must trim it instead of submitting the whole row.
    const source = `[guide](./target.txt) ${'é'.repeat(6_000)}\n`;
    await page.route('**/api/workspaces/workspace/files/read?*', (route) =>
      route.fulfill({
        json: {
          file: {
            encoding: 'utf-8',
            content: source,
            size: new TextEncoder().encode(source).length,
            revision: 'r1',
            nextOffset: null
          }
        }
      })
    );
    await page.route('**/api/workspaces/workspace/symbols/definition*', (route) => {
      if (route.request().method() === 'POST')
        bodies.push(
          route.request().postDataJSON() as {
            path: string;
            reference: {
              value: string;
              sourceContext: { text: string; position: number; from?: number; to?: number };
            };
          }
        );
      return route.fulfill({
        json: {
          definition: { state: 'READY', targets: [], references: [], paths: [], truncated: false }
        }
      });
    });
    await page.goto(
      `${fixture.url}file-tabs.html?navigation-ownership&navigation-any-file=${encodeURIComponent('docs/long.md')}`
    );
    await page.locator('#open-navigation-path').click();
    const frame = page.locator('.workspace-file-page-frame:visible');
    await frame.getByRole('button', { name: 'Edit file', exact: true }).click();
    const line = frame.locator('.cm-line').filter({ hasText: '[guide](./target.txt)' });
    await expect(line).toBeVisible();
    const linkPoint = await navigationPoint(line, './target.txt');
    await page.keyboard.down('Control');
    await page.mouse.move(linkPoint.x, linkPoint.y);
    await expect(frame.locator('.cm-code-navigation-target')).toHaveText('./target.txt');
    await page.mouse.click(linkPoint.x, linkPoint.y);
    await page.keyboard.up('Control');
    await expect.poll(() => bodies.length).toBe(1);
    const body = bodies[0]!;
    expect(body.path).toBe('docs/long.md');
    expect(body.reference.value).toBe('./target.txt');
    const bytes = new TextEncoder().encode(body.reference.sourceContext.text).byteLength;
    expect(bytes).toBeLessThanOrEqual(8 * 1024);
    const { text, position } = body.reference.sourceContext;
    // The submitted position and the submitted text share one coordinate base.
    const start = text.indexOf('./target.txt');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(position).toBeGreaterThanOrEqual(start);
    expect(position).toBeLessThan(start + './target.txt'.length);
  } finally {
    await fixture.close();
  }
});
