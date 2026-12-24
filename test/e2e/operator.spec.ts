import { test, expect } from '@playwright/test';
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
    await expect(choices).toHaveCount(2);
    await expect(page.locator('.settings-panel')).not.toContainText('synthetic-chat-id');
    await choices.filter({ hasText: 'Example chat' }).getByRole('button').click();
    const confirm = page.getByRole('dialog');
    await expect(confirm).toContainText('Chat · Example chat');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(acquire()).rejects.toThrow('NOT_BOUND');
    await choices.filter({ hasText: 'Example session' }).getByRole('button').click();
    await expect(confirm).toContainText('Work · example · Example session');
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Allow Agent to debug this workbench' })
      .click();
    await expect(page.locator('.operator-status')).toBeVisible();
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
