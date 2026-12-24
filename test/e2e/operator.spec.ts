import { test, expect, chromium } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { attachOperator } from './support/operator-channel.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
test('Workbench Operator applies exact preview versions and rejects stale stops across Run scopes', async ({
  page
}) => {
  const work = await mkdtemp(join(tmpdir(), 'operator-'));
  const vite = await startCustomThemeFixture('test/e2e/support/operator.html');
  const { appId, first, second, broken, js, control, acquire } = await attachOperator(page, work);
  try {
    await page.goto(vite.url + 'operator.html?chat');
    const choices = page.locator('.mar-settings-option-row');
    await expect(choices).toHaveCount(0);
    await page.getByRole('button', { name: 'Example chat' }).click();
    const confirm = page.getByRole('dialog');
    await expect(confirm).toContainText('Chat · Example chat');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(acquire()).rejects.toThrow('NOT_BOUND');
    await expect(choices).toHaveCount(0);
    await page.getByRole('button', { name: 'Example session' }).click();
    await expect(confirm).toContainText('Work · example · Example session');
    // Leaving the target invalidates the prompt even if the same session returns.
    await page.evaluate(() =>
      (window as unknown as { switchAwayAndBack(): void }).switchAwayAndBack()
    );
    await confirm.getByRole('button', { name: 'Allow workbench debugging' }).click();
    await expect(
      page.getByText('The selected session changed. Choose a session again.')
    ).toBeVisible();
    await expect(choices).toHaveCount(0);
    await expect(acquire()).rejects.toThrow('NOT_BOUND');
    await page.getByRole('button', { name: 'Example session' }).click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Allow workbench debugging' })
      .click();
    await expect(page.locator('main')).toHaveAttribute('data-bound', 'Example session');
    await expect(page.locator('.operator-status')).toHaveCount(0);
    await expect(choices).toHaveCount(1);
    await expect(choices).toContainText('Example session');
    await expect(choices).not.toContainText('synthetic-chat-id');
    expect(await control.local(1, 'example', 'another', '1', work)).toBeUndefined();
    const openCard = (snapshotId: string) =>
      page.evaluate(
        ({ appId, snapshotId }) =>
          (
            window as unknown as {
              previewCard(id: string, snapshot: string, name: string): Promise<void>;
            }
          ).previewCard(appId, snapshotId, 'Sample'),
        { appId, snapshotId }
      );
    const card = async (snapshotId: string) => {
      const request = openCard(snapshotId);
      await confirm.getByRole('button', { name: 'Start preview' }).click();
      await request;
    };
    const a = await acquire();
    let instance: string;
    try {
      const { cli } = a;
      expect((await cli('describe')).sessionId).toBe('sample');
      const previous = (await cli('snapshot')).items[0].ref;
      const ref = (await cli('snapshot')).items[0].ref;
      await expect(cli('inspect', '--ref', previous)).rejects.toThrow('STALE_REFERENCE');
      expect(
        (await cli('inspect', '--selector', '#sample', '--styles', 'color, background-color'))
          .styles
      ).toHaveProperty('background-color');
      // A typo must never dispatch an action against a different target.
      await expect(cli('inspect', '--ref', ref, '--ref', ref)).rejects.toThrow('INVALID_ARGUMENT');
      await expect(cli('describe', '--snapshot', first)).rejects.toThrow('INVALID_ARGUMENT');
      await expect(cli('click', '--ref', ref, '--value', 'unexpected')).rejects.toThrow(
        'INVALID_ARGUMENT'
      );
      await expect(cli('extension', 'stop', appId, '--snapshot', first)).rejects.toThrow(
        'INVALID_ARGUMENT'
      );
      await card(first);
      const [fromCard] = (await cli('describe')).extensions;
      expect(fromCard.source).toBe('card');
      const target = await cli('extension', 'preview', appId, '--snapshot', first);
      instance = target.instanceId;
      expect(instance).toBe(fromCard.instanceId);
      expect((await cli('extension', 'preview', appId, '--snapshot', first)).instanceId).toBe(
        instance
      );
      expect((await cli('inspect', '--ref', ref)).styles.color).toBe('rgb(18, 52, 86)');
    } finally {
      await a.close();
    }
    const b = await acquire();
    try {
      const { cli } = b;
      expect((await cli('describe')).extensions[0].instanceId).toBe(instance);
      const stalePrompt = openCard(js);
      await expect(confirm.getByRole('button', { name: 'Start preview' })).toBeVisible();
      const next = await cli('extension', 'preview', appId, '--snapshot', second);
      expect(next.instanceId).not.toBe(instance);
      await expect(confirm).toHaveCount(0);
      await stalePrompt;
      expect((await cli('describe')).extensions[0].instanceId).toBe(next.instanceId);
      await expect(cli('extension', 'stop', appId, '--instance', instance)).rejects.toThrow(
        'PREVIEW_CHANGED'
      );
      expect((await cli('inspect', '--selector', '#sample')).styles.color).toBe('rgb(37, 98, 69)');
      const delayedCard = async () => {
        const resume = Promise.withResolvers<void>();
        const route = '**/extension-preview/*';
        await page.route(
          route,
          async (request) => {
            await resume.promise;
            await request.fallback();
          },
          { times: 1 }
        );
        const started = page.waitForRequest(
          (r) => r.method() === 'POST' && r.url().includes('/extension-preview/')
        );
        const done = card(first);
        await started;
        return async () => {
          resume.resolve();
          await done;
        };
      };
      const finish = await delayedCard();
      await expect(cli('extension', 'stop', appId, '--instance', next.instanceId)).rejects.toThrow(
        'PREVIEW_CHANGED'
      );
      await finish();
      const [replacement] = (await cli('describe')).extensions;
      expect(replacement).toMatchObject({ source: 'card', snapshotId: first });
      await expect(cli('extension', 'stop', appId, '--instance', next.instanceId)).rejects.toThrow(
        'PREVIEW_CHANGED'
      );
      await cli('extension', 'stop', appId, '--instance', replacement.instanceId);
      expect((await cli('describe')).extensions).toEqual([]);
      await expect(cli('extension', 'preview', appId, '--snapshot', broken)).rejects.toThrow(
        'ACTIVATION_FAILED'
      );
      expect((await cli('describe')).extensions).toEqual([]);
      const exit = page.locator('.preview-controls').getByRole('button', { name: 'Exit preview' });
      // Exiting must release the command even when a module import has not settled.
      const held = Promise.withResolvers<void>();
      const importing = Promise.withResolvers<void>();
      await page.route(
        (url) => url.pathname.includes('/' + js + '/') && url.pathname.endsWith('/extension.js'),
        async (route) => {
          importing.resolve();
          await held.promise;
          await route.fallback();
        },
        { times: 1 }
      );
      const stopped = cli('extension', 'preview', appId, '--snapshot', js).then(
        () => 'activated',
        (error: Error) => error.message
      );
      try {
        await Promise.race([
          importing.promise,
          stopped.then((message) => {
            throw Error(message);
          })
        ]);
        await exit.click();
        await expect(stopped).resolves.toContain('PREVIEW_CHANGED');
        expect((await cli('describe')).extensions).toEqual([]);
      } finally {
        held.resolve();
      }
      await cli('extension', 'preview', appId, '--snapshot', js);
      await expect(page.locator('body')).toHaveAttribute('data-sample', 'work');
      const release = await delayedCard();
      await exit.click();
      await expect(page.locator('body')).not.toHaveAttribute('data-sample', 'work');
      await release();
      expect((await cli('describe')).extensions).toEqual([]);
      await cli('extension', 'preview', appId, '--snapshot', js);
      await choices.getByRole('button', { name: 'Revoke access' }).click();
      await expect(cli('describe')).rejects.toThrow();
      await expect(page.locator('body')).toHaveAttribute('data-sample', 'work');
      await exit.click();
      await expect(page.locator('body')).not.toHaveAttribute('data-sample', 'work');
    } finally {
      await b.close();
    }
  } finally {
    control.disconnect();
    await vite.close();
    await rm(work, { recursive: true, force: true });
  }
});

test('Workbench capture requires confirmation, validates the tab and releases stalled requests', async ({
  page,
  browserName
}) => {
  const work = await mkdtemp(join(tmpdir(), 'operator-capture-'));
  const vite = await startCustomThemeFixture('test/e2e/support/operator.html');
  const { control, acquire } = await attachOperator(page, work);
  try {
    await page.goto(vite.url + 'operator.html');
    await page.getByRole('button', { name: 'Example session' }).click();
    const confirm = page.getByRole('dialog');
    await confirm.getByRole('button', { name: 'Allow workbench debugging' }).click();
    await expect(page.locator('main')).toHaveAttribute('data-bound', 'Example session');
    const lease = await acquire();
    try {
      const { cli } = lease;
      await page.evaluate((engine) => {
        // WebKit only plays synthetic canvas streams on a visible video element.
        if (engine === 'webkit') {
          const play = HTMLVideoElement.prototype.play;
          HTMLVideoElement.prototype.play = function () {
            this.style.cssText = 'position:fixed;inset:0;z-index:9999';
            document.body.append(this);
            return play.call(this).finally(() => this.remove());
          };
        }
        (window as unknown as { renameSession(): void }).renameSession();
        let handle = '';
        Object.defineProperty(navigator, 'mediaDevices', {
          value: {
            setCaptureHandleConfig(config: { handle: string }) {
              handle = config.handle;
            },
            async getDisplayMedia(options: { selfBrowserSurface?: string }) {
              document.body.dataset.surface = options.selfBrowserSurface;
              document.body.dataset.captureRequested = String(navigator.userActivation.isActive);
              const source = document.body.dataset.source;
              if (!source) throw new DOMException('Denied', 'NotAllowedError');
              const canvas = document.createElement('canvas');
              const stream = canvas.captureStream();
              const track = stream.getVideoTracks()[0]!;
              Object.assign(track, {
                getCaptureHandle: () => ({ handle: source === 'current' ? handle : 'other' })
              });
              Object.assign(window, { captureTrack: track });
              canvas.getContext('2d')!.fillRect(0, 0, 30, 30);
              return stream;
            }
          }
        });
      }, browserName);
      const requestCapture = () =>
        expect(cli('screenshot', '-o', 'viewport.png')).rejects.toThrow('CAPTURE_UNAVAILABLE');
      const cancelled = requestCapture();
      await expect(confirm).toContainText('Work · example · Renamed session');
      await confirm.getByRole('button', { name: 'Cancel' }).click();
      await cancelled;
      await expect(page.locator('body')).not.toHaveAttribute('data-capture-requested');
      const denied = requestCapture();
      await confirm.getByRole('button', { name: 'Capture this tab' }).click();
      await denied;
      await expect(confirm).toHaveCount(0);
      await expect(page.locator('body')).toHaveAttribute('data-capture-requested', 'true');
      await expect(page.locator('.operator-status')).toHaveCount(0);
      await expect(page.locator('body')).toHaveAttribute('data-surface', 'include');
      for (const source of ['other', 'current']) {
        await page.evaluate((value) => {
          document.body.dataset.source = value;
        }, source);
        const capture =
          source === 'other' ? requestCapture() : cli('screenshot', '-o', 'viewport.png');
        await confirm.getByRole('button', { name: 'Capture this tab' }).click();
        await capture;
        expect(
          await page.evaluate(
            () => (window as unknown as { captureTrack: MediaStreamTrack }).captureTrack.readyState
          )
        ).toBe('ended');
      }
      // A shared stream may never provide a first frame. Expiry must release the command.
      await page.evaluate(() => {
        const deadline = new AbortController();
        const timeout = AbortSignal.timeout;
        AbortSignal.timeout = (ms) => {
          if (ms !== 30000) return timeout(ms);
          AbortSignal.timeout = timeout;
          return deadline.signal;
        };
        const play = HTMLVideoElement.prototype.play;
        HTMLVideoElement.prototype.play = function () {
          HTMLVideoElement.prototype.play = play;
          deadline.abort();
          return new Promise<void>(() => {});
        };
      });
      const expired = requestCapture();
      await confirm.getByRole('button', { name: 'Capture this tab' }).click();
      await expired;
      expect((await cli('describe')).sessionId).toBe('sample');
      const revoked = expect(cli('screenshot', '-o', 'revoked.png')).rejects.toThrow();
      await expect(confirm).toBeVisible();
      const other = await page.context().newPage();
      await other.route('**/revoke', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<main></main>' })
      );
      await other.goto(vite.url + 'revoke');
      await other.evaluate(() => {
        const key = Object.keys(localStorage).find((id) => id.startsWith('mar.operator.v1.'))!;
        localStorage.removeItem(key);
      });
      await expect(confirm).toHaveCount(0);
      await expect(page.locator('main[data-bound]')).toHaveCount(0);
      await revoked;
      await other.close();
    } finally {
      await lease.close();
    }
  } finally {
    control.disconnect();
    await vite.close();
    await rm(work, { recursive: true, force: true });
  }
});

test('Debugging access survives browser restart but not account changes or revocation', async ({
  browserName
}, testInfo) => {
  test.skip(browserName !== 'chromium', 'Persistent Chromium profile');
  const vite = await startCustomThemeFixture('test/e2e/support/operator.html');
  const profile = testInfo.outputPath('profile');
  try {
    for (const phase of ['authorize', 'other', 'restore', 'revoked']) {
      const context = await chromium.launchPersistentContext(profile, { headless: true });
      try {
        const page = context.pages()[0]!;
        const bindings: string[] = [];
        await page.route('**/api/**', async (route) => {
          const req = route.request();
          if (req.url().endsWith('/operator')) {
            if (!bindings.length && phase === 'authorize')
              await page.evaluate(() => window.dispatchEvent(new Event('focus')));
            bindings.push(req.postDataJSON().target.sessionId);
            return route.fulfill({ json: { bindingId: 'test' } });
          }
          return route.fulfill({ json: { items: [] } });
        });
        await page.goto(vite.url + 'operator.html?account=' + (phase === 'other' ? '2' : '1'));
        const status = page.locator('main[data-bound]');
        await expect(page.getByRole('tab', { name: 'Workbench debugging' })).toBeVisible();
        if (phase === 'authorize') {
          await page.getByRole('button', { name: 'Example session' }).click();
          await page
            .getByRole('dialog')
            .getByRole('button', { name: 'Allow workbench debugging' })
            .click();
        }
        if (phase === 'authorize' || phase === 'restore') {
          await expect(status).toHaveAttribute('data-bound', 'Example session');
          expect(bindings).toEqual(['sample']);
          if (phase === 'restore') {
            const connect = (id?: string) =>
              page.evaluate(
                (id) =>
                  (window as unknown as { connectOperator: (id?: string) => void }).connectOperator(
                    id
                  ),
                id
              );
            await connect();
            await expect(status).toHaveCount(0);
            await expect(page.locator('.mar-settings-option-row')).toContainText('Example session');
            await connect('replacement');
            await expect(status).toHaveAttribute('data-bound', 'Example session');
            expect(bindings).toEqual(['sample', 'sample']);
            const revoke = page.getByRole('button', { name: 'Revoke access', exact: true });
            await page.setViewportSize({ width: 360, height: 780 });
            await expect(revoke.locator('svg')).toBeVisible();
            const info = await page.locator('.mar-settings-option-row > div').boundingBox();
            const action = await revoke.boundingBox();
            expect(action!.x).toBeGreaterThanOrEqual(info!.x + info!.width);
            expect(
              Math.abs(action!.y + action!.height / 2 - info!.y - info!.height / 2)
            ).toBeLessThan(1);
            expect(action!.x + action!.width).toBeLessThanOrEqual(360);
            await page.evaluate(() => {
              const original = Storage.prototype.removeItem;
              Storage.prototype.removeItem = function () {
                Storage.prototype.removeItem = original;
                throw new Error('Storage blocked');
              };
            });
            await revoke.click();
            await expect(status).toHaveCount(0);
            await expect(revoke).toBeVisible();
            await expect(page.locator('.mar-settings-option-row')).toContainText('Example session');
            await revoke.click();
            await expect(status).toHaveCount(0);
          }
        } else {
          await expect(page.locator('.settings-panel')).toContainText('No sessions authorized');
          expect(bindings).toEqual([]);
        }
      } finally {
        await context.close();
      }
    }
  } finally {
    await vite.close();
    await rm(profile, { recursive: true, force: true });
  }
});
