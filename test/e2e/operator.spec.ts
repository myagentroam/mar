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
    await expect(page.locator('.operator-status')).toBeVisible();
    await expect(choices).toHaveCount(1);
    await expect(choices).toContainText('Example session');
    await expect(choices).not.toContainText('synthetic-chat-id');
    expect(await control.local(1, 'example', 'another', '1', work)).toBeUndefined();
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
      const target = await cli('extension', 'preview', appId, '--snapshot', first);
      instance = target.instanceId;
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
      const next = await cli('extension', 'preview', appId, '--snapshot', second);
      expect(next.instanceId).not.toBe(instance);
      await expect(cli('extension', 'stop', appId, '--instance', instance)).rejects.toThrow(
        'PREVIEW_CHANGED'
      );
      expect((await cli('inspect', '--selector', '#sample')).styles.color).toBe('rgb(37, 98, 69)');
      await expect(cli('extension', 'preview', appId, '--snapshot', broken)).rejects.toThrow(
        'ACTIVATION_FAILED'
      );
      expect((await cli('describe')).extensions).toEqual([]);
      await cli('extension', 'preview', appId, '--snapshot', js);
      await expect(page.locator('body')).toHaveAttribute('data-sample', 'work');
      await page.locator('.operator-status button').click();
      await expect(page.locator('body')).not.toHaveAttribute('data-sample', 'work');
      await expect(cli('describe')).rejects.toThrow();
    } finally {
      await b.close();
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
        const status = page.locator('.operator-status');
        await expect(page.getByRole('tab', { name: 'Workbench debugging' })).toBeVisible();
        if (phase === 'authorize') {
          await page.getByRole('button', { name: 'Example session' }).click();
          await page
            .getByRole('dialog')
            .getByRole('button', { name: 'Allow workbench debugging' })
            .click();
        }
        if (phase === 'authorize' || phase === 'restore') {
          await expect(status).toContainText('Example session');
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
            await expect(status).toContainText('Example session');
            expect(bindings).toEqual(['sample', 'sample']);
            const revoke = page.getByRole('button', { name: 'Revoke access', exact: true });
            await expect(revoke.locator('svg')).toBeVisible();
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
