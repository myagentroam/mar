import { test, expect, chromium } from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
    const choices = page.locator('.authorized-target');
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
      await page.evaluate(() =>
        (window as unknown as { switchAwayAndBack(): void }).switchAwayAndBack()
      );
      expect((await cli('describe')).authorized.sessionId).toBe('sample');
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
      await choices.getByRole('menuitem', { name: 'Revoke debugging access' }).click();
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

test('Workbench renders visible DOM regions without a prompt or changing the live tab', async ({
  page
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
      const shot = async (name: string, ...args: string[]) => {
        await cli('screenshot', ...args, '-o', name + '.png');
        const data = await readFile(join(work, name + '.png'));
        return [data.readUInt32BE(16), data.readUInt32BE(20)];
      };
      const ref = (await cli('snapshot')).items.find(
        (item: { name: string }) => item.name === 'Example'
      ).ref;
      await page.setViewportSize({ width: 640, height: 480 });
      await page.evaluate(() => {
        const sample = document.querySelector<HTMLElement>('#sample')!;
        sample.style.cssText =
          'position:fixed;left:-10px;top:60px;width:100px;height:50px;background:blue;box-sizing:border-box;margin:0;';
        sample.focus();
        const cover = document.createElement('div');
        cover.style.cssText =
          'position:fixed;left:0;top:60px;width:22px;height:22px;background:#ff0000;z-index:99999';
        // A broken image URL must not prevent capturing the rest of the page.
        const broken = new Image();
        broken.src = 'https://[invalid';
        document.body.append(broken);
        document.body.append(cover);
      });
      expect(await shot('viewport')).toEqual([640, 480]);
      expect(await shot('element', '--ref', ref)).toEqual([90, 50]);
      expect(await shot('css', '--selector', '#sample')).toEqual([90, 50]);
      expect(await shot('region', '--clip', '0,60,90,50')).toEqual([90, 50]);
      expect(await shot('partial', '--clip', '-30,10,65,100')).toEqual([35, 100]);
      expect(await shot('large', '--clip', '0,0,100000000,100000000')).toEqual([640, 480]);
      const data = await readFile(join(work, 'css.png'));
      const pixel = (png: Buffer) =>
        page.evaluate(async (base64) => {
          const image = new Image();
          image.src = 'data:image/png;base64,' + base64;
          await image.decode();
          const ctx = document.createElement('canvas').getContext('2d')!;
          ctx.drawImage(image, 0, 0);
          return Array.from(ctx.getImageData(10, 10, 1, 1).data);
        }, png.toString('base64'));
      expect(await pixel(data)).toEqual([255, 0, 0, 255]);
      await expect(page.locator('#sample')).toBeFocused();
      await expect(confirm).toHaveCount(0);
      await expect(shot('css')).rejects.toThrow('OUTPUT_EXISTS');
      expect(await readFile(join(work, 'css.png'))).toEqual(data);
      await cli('snapshot');
      for (const [code, ...args] of [
        ['INVALID_ARGUMENT', '--clip', '0,0,-1,2'],
        ['INVALID_ARGUMENT', '--clip', '1,2,3,4', '--selector', 'main'],
        ['INVALID_ARGUMENT', '--ref', 'e1', '--selector', 'main'],
        ['STALE_REFERENCE', '--ref', ref],
        ['TARGET_NOT_FOUND', '--selector', '#absent'],
        ['INVALID_SELECTOR', '--selector', '['],
        ['TARGET_NOT_VISIBLE', '--clip', '700,0,1,2']
      ])
        await expect(shot('invalid', ...args)).rejects.toThrow(code!);
      await page.evaluate(() => {
        const el = document.createElement('div');
        el.style.cssText = 'position:fixed;top:0;height:20px;overflow:hidden';
        el.innerHTML = '<div style="height:50px"></div><button id="clipped">Hidden</button>';
        document.body.append(el);
      });
      await expect(shot('hidden', '--selector', '#clipped')).rejects.toThrow('TARGET_NOT_VISIBLE');
      // Compare the rendered header with the browser's actual sticky geometry.
      await page.evaluate(() => {
        const scroller = document.createElement('div');
        scroller.id = 'scroller';
        scroller.style.cssText =
          'position:fixed;left:120px;top:20px;width:160px;height:120px;overflow:auto;background:black;z-index:2000';
        scroller.innerHTML =
          '<div style="height:60px"></div><section style="height:160px"><div id="sticky" style="position:sticky;top:0;background:lime;height:20px"></div></section><div style="height:300px"></div>';
        document.body.append(scroller);
      });
      for (const top of [20, 90, 210]) {
        const y = await page.evaluate((offset) => {
          const scroller = document.querySelector('#scroller')!;
          scroller.scrollTop = offset;
          return (
            document.querySelector('#sticky')!.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top
          );
        }, top);
        await shot('scroll' + top, '--selector', '#scroller');
        const png = await readFile(join(work, 'scroll' + top + '.png'));
        const rows = await page.evaluate(async (base64) => {
          const image = new Image();
          image.src = 'data:image/png;base64,' + base64;
          await image.decode();
          const ctx = document.createElement('canvas').getContext('2d')!;
          ctx.drawImage(image, 0, 0);
          return Array.from({ length: 120 }, (_, i) => i).filter(
            (i) => ctx.getImageData(40, i, 1, 1).data[1] === 255
          );
        }, png.toString('base64'));
        expect.soft([rows[0], rows.at(-1)], 'scrollTop ' + top).toEqual([Math.max(0, y), y + 19]);
      }
      await page.evaluate(() => {
        const list = document.querySelector<HTMLElement>('#scroller')!;
        list.innerHTML =
          '<div style="position:sticky;top:0;height:20px;background:lime"></div><div style="height:600px"></div>';
        list.scrollTop = 300;
      });
      await shot('pinned', '--selector', '#scroller');
      expect.soft(await pixel(await readFile(join(work, 'pinned.png')))).toEqual([0, 255, 0, 255]);
      // A horizontal flex strip must not become a stack when scrolled.
      await page.evaluate(() => {
        const strip = document.querySelector<HTMLElement>('#scroller')!;
        strip.style.display = 'flex';
        strip.scrollTop = 0;
        strip.style.gap = '10px';
        strip.innerHTML =
          '<div style="flex:none;width:160px;height:100px;background:red"></div><div style="flex:none;width:160px;height:100px;background:blue"></div>';
        strip.scrollLeft = 170;
      });
      await shot('strip', '--selector', '#scroller');
      const strip = await readFile(join(work, 'strip.png'));
      expect(await pixel(strip)).toEqual([0, 0, 255, 255]);
      await page.evaluate(() => {
        const strip = document.querySelector<HTMLElement>('#scroller')!;
        strip.style.display = 'grid';
        strip.style.gridTemplateColumns = '160px 160px';
        strip.scrollLeft = 170;
      });
      await shot('grid', '--selector', '#scroller');
      expect(await pixel(await readFile(join(work, 'grid.png')))).toEqual([0, 0, 255, 255]);
      // Stall image decoding after capture starts. Expiry and revocation must both discard it.
      const stall = (expire: boolean) =>
        page.evaluate((expire) => {
          let controller: AbortController | undefined;
          if (expire) {
            const timeout = AbortSignal.timeout;
            AbortSignal.timeout = (ms) => {
              if (ms !== 30000) return timeout(ms);
              AbortSignal.timeout = timeout;
              controller = new AbortController();
              return controller.signal;
            };
          }
          const decode = HTMLImageElement.prototype.decode;
          HTMLImageElement.prototype.decode = function () {
            if (!this.src.startsWith('data:image/svg+xml')) return decode.call(this);
            HTMLImageElement.prototype.decode = decode;
            controller?.abort();
            return new Promise<void>((resolve) => {
              Object.assign(window, { releaseDecode: resolve });
            });
          };
        }, expire);
      const resume = () =>
        page.evaluate(() => {
          const w = window as unknown as { releaseDecode?: () => void };
          w.releaseDecode!();
          delete w.releaseDecode;
        });
      await stall(true);
      await expect(shot('expired')).rejects.toThrow('CAPTURE_TIMEOUT');
      await resume();
      expect((await cli('describe')).sessionId).toBe('sample');
      await stall(false);
      const revoked = expect(shot('revoked')).rejects.toThrow();
      await page.waitForFunction(() => 'releaseDecode' in window);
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
      await resume();
      await revoked;
      await expect(readFile(join(work, 'revoked.png'))).rejects.toMatchObject({ code: 'ENOENT' });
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

test('A tab restores all operators from existing grants independently of the visible session', async ({
  page
}) => {
  const vite = await startCustomThemeFixture('test/e2e/support/operator.html');
  const bindings: string[] = [];
  try {
    await page.route('**/api/**', async (route) => {
      const req = route.request();
      if (req.url().endsWith('/operator')) {
        const target = req.postDataJSON().target;
        bindings.push(target.sessionId ?? target.conversationId);
        return route.fulfill({ json: { bindingId: 'binding-' + bindings.length } });
      }
      return route.fulfill({ json: { items: [] } });
    });
    await page.addInitScript(() => {
      Object.defineProperty(crypto, 'randomUUID', { value: undefined });
      const target = { nodeId: 'test', workspaceId: 'example', sessionId: 'sample' };
      localStorage.setItem(
        'mar.operator.v1.1.["test","example","sample"]',
        JSON.stringify({ target, title: 'Example session', workspace: 'example' })
      );
    });
    await page.goto(vite.url + 'operator.html?chat');
    const status = page.locator('main');
    await expect(status).toHaveAttribute('data-bound', 'Example session');
    await page.getByRole('button', { name: 'Example chat' }).click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Allow workbench debugging' })
      .click();
    await expect(status).toHaveAttribute('data-bound', 'Example chat|Example session');
    await page.goto(vite.url + 'operator.html');
    await expect(status).toHaveAttribute('data-bound', 'Example chat|Example session');
    const row = page.locator('.authorized-target').filter({ hasText: 'Example session' });
    await row.getByRole('menuitem', { name: 'Revoke debugging access' }).click();
    await expect(status).toHaveAttribute('data-bound', 'Example chat');
    await expect(page.locator('.authorized-target')).toHaveCount(0);
    expect(
      await page.evaluate(() =>
        Object.keys(localStorage).filter((key) => key.startsWith('mar.operator.v1.1.'))
      )
    ).toEqual(['mar.operator.v1.1.["test","synthetic-chat-id"]']);
    expect(bindings.slice(0, 2)).toEqual(['sample', 'synthetic-chat-id']);
    expect(bindings.slice(2).sort()).toEqual(['sample', 'synthetic-chat-id']);
  } finally {
    await vite.close();
  }
});

test('An older confirmation cannot replace a grant made in another tab', async ({ page }) => {
  const vite = await startCustomThemeFixture('test/e2e/support/operator.html');
  const other = await page.context().newPage();
  const binds: string[] = [];
  try {
    await page.context().route('**/api/**', (route) => {
      if (route.request().url().endsWith('/operator')) {
        binds.push(route.request().postDataJSON().decisionId);
        return route.fulfill({ json: { bindingId: 'bound-' + binds.length } });
      }
      return route.fulfill({ json: { items: [] } });
    });
    const prompt = async (tab: typeof page) => {
      await tab.goto(vite.url + 'operator.html');
      await tab.getByRole('button', { name: 'Example session' }).click();
      const confirm = tab
        .getByRole('dialog')
        .getByRole('button', { name: 'Allow workbench debugging' });
      await expect(confirm).toBeVisible();
      return confirm;
    };
    const older = await prompt(page);
    await (await prompt(other)).click();
    await expect(other.locator('main')).toHaveAttribute('data-bound', 'Example session');
    await expect(page.locator('.authorized-target')).toContainText('Revoke debugging access');
    await expect(page.locator('main[data-bound]')).toHaveCount(0);
    await older.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.authorized-target')).toContainText('Revoke debugging access');
    await expect(page.locator('main[data-bound]')).toHaveCount(0);
    await expect(other.locator('main')).toHaveAttribute('data-bound', 'Example session');
    expect(binds).toHaveLength(1);
    await other
      .locator('.authorized-target')
      .getByRole('menuitem', { name: 'Revoke debugging access' })
      .click();
    await expect(page.locator('.authorized-target')).toHaveCount(0);
    const pending = await prompt(page);
    await (await prompt(other)).click();
    await expect(page.locator('.authorized-target')).toHaveCount(1);
    await other
      .locator('.authorized-target')
      .getByRole('menuitem', { name: 'Revoke debugging access' })
      .click();
    await expect(page.locator('.authorized-target')).toHaveCount(0);
    await pending.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.authorized-target')).toHaveCount(0);
    expect(binds).toHaveLength(2);
  } finally {
    await other.close();
    await vite.close();
  }
});

test('An opener copy gets a distinct terminal while refresh keeps its identity', async ({
  page
}) => {
  const vite = await startCustomThemeFixture('test/e2e/support/operator.html');
  try {
    await page.context().route('**/api/**', (route) => route.fulfill({ json: { items: [] } }));
    const url = vite.url + 'operator.html';
    await page.goto(url);
    await expect(page.locator('main')).toBeVisible();
    const read = () => sessionStorage.getItem('mar.operator.terminal');
    const original = await page.evaluate(read);
    expect(original).toBeTruthy();
    const [other] = await Promise.all([
      page.waitForEvent('popup'),
      page.evaluate((u) => {
        window.open(u, '_blank');
      }, url)
    ]);
    try {
      await expect(other.locator('main')).toBeVisible();
      const terminal = await other.evaluate(read);
      expect(terminal).toBeTruthy();
      expect(terminal).not.toBe(original);
      await other.reload();
      await expect(other.locator('main')).toBeVisible();
      expect(await other.evaluate(read)).toBe(terminal);
      expect(await page.evaluate(read)).toBe(original);
    } finally {
      await other.close();
    }
  } finally {
    await vite.close();
  }
});

test('A standby tab does not claim another tab’s grant after reconnect or rapid reauthorization', async ({
  page
}) => {
  const vite = await startCustomThemeFixture('test/e2e/support/operator.html');
  const requests: string[] = [];
  try {
    await page.route('**/api/**', (route) => {
      const req = route.request();
      if (req.url().endsWith('/operator')) {
        requests.push(req.postDataJSON().connectionId);
        return route.fulfill({ json: { bindingId: 'registered-' + requests.length } });
      }
      return route.fulfill({ json: { items: [] } });
    });
    await page.clock.install();
    await page.goto(vite.url + 'operator.html');
    const row = page.locator('.authorized-target');
    await page.evaluate(() => {
      const key = 'mar.operator.v1.1.["test","example","sample"]';
      const value = JSON.stringify({
        target: { nodeId: 'test', workspaceId: 'example', sessionId: 'sample' },
        title: 'Example session',
        workspace: 'example'
      });
      localStorage.setItem(key, value);
      dispatchEvent(
        new StorageEvent('storage', { key, newValue: value, storageArea: localStorage })
      );
    });
    await expect(row).toContainText('Revoke debugging access');
    await expect(page.locator('main[data-bound]')).toHaveCount(0);
    await page.evaluate(() =>
      (window as unknown as { connectOperator(id: string): void }).connectOperator('second')
    );
    await expect(row).toContainText('Revoke debugging access');
    await expect(page.locator('main[data-bound]')).toHaveCount(0);
    expect(requests).toEqual([]);
    await page.clock.fastForward(60000);
    expect(requests).toEqual([]);
    await page.evaluate(() => {
      const key = 'mar.operator.v1.1.["test","example","sample"]';
      const value = localStorage.getItem(key);
      // Both writes finished before the first storage event reached this tab.
      for (const newValue of [null, value])
        dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea: localStorage }));
    });
    await expect(row).toContainText('Revoke debugging access');
    await expect(page.locator('main[data-bound]')).toHaveCount(0);
    await page.clock.fastForward(60000);
    expect(requests).toEqual([]);
    await row.getByRole('menuitem', { name: 'Revoke debugging access' }).click();
    await expect(row).toHaveCount(0);
  } finally {
    await vite.close();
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
        await expect(page.getByRole('button', { name: 'Example session' })).toBeVisible();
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
            await expect(page.locator('.authorized-target')).toContainText('Example session');
            await connect('replacement');
            await expect(status).toHaveAttribute('data-bound', 'Example session');
            expect(bindings).toEqual(['sample', 'sample']);
            const revoke = page.getByRole('menuitem', {
              name: 'Revoke debugging access',
              exact: true
            });
            await page.setViewportSize({ width: 360, height: 780 });
            await expect(revoke.locator('svg')).toBeVisible();
            const info = await page.locator('.authorized-target strong').boundingBox();
            const action = await revoke.boundingBox();
            expect(action!.y).toBeGreaterThanOrEqual(info!.y + info!.height - 1);
            expect(action!.x).toBeGreaterThanOrEqual(0);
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
            await expect(page.locator('.authorized-target')).toContainText('Example session');
            await revoke.click();
            await expect(status).toHaveCount(0);
          }
        } else {
          await expect(page.locator('.authorized-target')).toHaveCount(0);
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
