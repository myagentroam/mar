import { _electron, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import test from 'node:test';
// No shared account, app profile, Web server or actual desktop input.
test('setup, isolated workbench and named popup', { timeout: 45000 }, async (t) => {
  const id = randomUUID();
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<title>Fixture</title><button>Open</button>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/console';
  const client = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    args: [resolve(import.meta.dirname, '..')],
    env: { ...process.env, MAR_TEST_RUN_ID: id },
    timeout: 15000
  });
  const dir = await client.evaluate(({ app }) => app.getPath('userData'));
  t.after(async () => {
    await client.close();
    if (dir.endsWith(id)) await rm(dir, { recursive: true, force: true });
  });
  const form = await client.firstWindow();
  form.setDefaultTimeout(8000);
  const nodeOpening = client.waitForEvent('window', { timeout: 5000 });
  await form.click('.setup-nodes');
  const nodePanel = await nodeOpening;
  await nodePanel.waitForURL((u) => u.hash === '#nodes');
  await expect(nodePanel.locator('.nodes header h1')).toHaveText(/Local nodes|本机节点/);
  await expect(nodePanel.locator('.nodes .primary')).toBeDisabled();
  assert.equal(await nodePanel.evaluate(() => typeof window.localDesktop.connect), 'undefined');
  assert.equal(await form.evaluate(() => typeof window.localDesktop.manage), 'undefined');
  await nodePanel.close();
  await form.fill('input', 'file:///tmp');
  await form.click('button[type=submit]');
  await form.waitForSelector('[aria-invalid=true]');
  await form.fill('input', url);
  await form.click('button[type=submit]');
  const page = await client
    .context()
    .waitForEvent('page', { predicate: (page) => page.url() === url, timeout: 3000 })
    .catch(() =>
      client
        .context()
        .pages()
        .find((p) => p.url() === url)
    );
  assert.ok(page);
  assert.deepEqual(
    await page.evaluate(() => [
      window.marDesktop.version,
      typeof window.require,
      typeof window.localDesktop
    ]),
    [1, 'undefined', 'undefined']
  );
  await client.evaluate(({ shell }) => {
    shell.openExternal = async (url) => {
      globalThis.previewOpened = url;
    };
  });
  const external = await page.evaluate(() => {
    const w = window.open('', 'mar-markdown-preview');
    w.opener = null;
    const target =
      location.origin + '/console?standaloneFile=1&markdownPreview=1#preview=' + 'a'.repeat(64);
    w.location.replace(target);
    return target;
  });
  await expect.poll(() => client.evaluate(() => globalThis.previewOpened)).toBe(external);
  const siteLink = await page.evaluate(() => {
    const w = window.open('', '_blank');
    w.opener = null;
    const href =
      location.origin +
      '/api/nodes/n/workspaces/w/html-preview/example.html?__mar_preview=' +
      'b'.repeat(64);
    w.location.replace(href);
    return href;
  });
  await expect.poll(() => client.evaluate(() => globalThis.previewOpened)).toBe(siteLink);
  const opened = client.context().waitForEvent('page', { timeout: 5000 });
  await page.evaluate(() => {
    const w = window.open('', 'mar-file-preview');
    w.location.replace('/console?standaloneFile=1');
  });
  const child = await opened;
  await child.waitForURL('**/*standaloneFile=1', { timeout: 5000 });
  assert.equal(await child.evaluate(() => typeof window.marDesktop), 'undefined');
  if (process.platform === 'win32') {
    const shape = await client.evaluate(({ BrowserWindow, Menu }) => {
      const win = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().includes('standaloneFile')
      );
      win.setBounds({ x: 74, y: 82, width: 710, height: 520 });
      win.focus();
      Menu.getApplicationMenu().items[2].submenu.items[0].click();
      return [win.isAlwaysOnTop(), win.getBounds()];
    });
    assert.equal(shape[0], true);
    await child.close();
    const again = client.context().waitForEvent('page', { timeout: 5000 });
    await page.evaluate(() => {
      window.open('/console?standaloneFile=1', 'mar-file-preview');
    });
    const restored = await again;
    await restored.waitForURL('**/*standaloneFile=1', { timeout: 5000 });
    const actual = await client.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().includes('standaloneFile')
      );
      return [w.isAlwaysOnTop(), w.getBounds()];
    });
    assert.deepEqual(actual, shape);
    await restored.close();
  } else await child.close();
  const offset = () =>
    client.evaluate(
      ({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((w) => w.webContents.getURL().endsWith('frame.html'))
          .contentView.children[0].getBounds().y
    );
  if (process.platform === 'win32') assert.equal(await offset(), 32);
  await page.evaluate(() => {
    window.marDesktop.overlay(true);
    window.marDesktop.appearance({
      page: '#112233',
      panel: '#233445',
      chrome: '#334455',
      text: '#ffffff',
      accent: '#dddddd',
      dark: true
    });
  });
  assert.equal(await offset(), 0);
  const show = async (index, hash) => {
    const opening = client.waitForEvent('window', { timeout: 5000 });
    await client.evaluate(
      ({ Menu }, i) => Menu.getApplicationMenu().items[0].submenu.items[i].click(),
      index
    );
    const panel = await opening;
    await panel.waitForURL((u) => u.hash === '#' + hash, { timeout: 5000 });
    return panel;
  };
  await client.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu();
    menu.once('menu-will-show', () => {
      globalThis.menuShown = true;
      setTimeout(() => menu.closePopup(), 50);
    });
  });
  await page.evaluate(() => window.marDesktop.showMenu());
  await expect.poll(() => client.evaluate(() => !!globalThis.menuShown)).toBe(true);
  const opening = client.waitForEvent('window', { timeout: 5000 });
  await page.evaluate(() => window.marDesktop.showDownloads());
  const list = await opening;
  await list.waitForURL((u) => u.hash === '#downloads');
  await list.waitForSelector('html[data-theme=dark]', { timeout: 5000 });
  assert.equal(
    await list.evaluate(() => getComputedStyle(document.body).backgroundColor),
    'rgb(17, 34, 51)'
  );
  await list.close();
  await client.evaluate(({ dialog }) => {
    dialog.showMessageBoxSync = () => 1;
  });
  assert.equal(await page.evaluate(() => Notification.requestPermission()), 'granted');
  await page.evaluate(() => {
    localStorage.setItem('mar-test-profile', 'selected');
    history.pushState(null, '', '/share/sample');
  });
  if (process.platform === 'win32') assert.equal(await offset(), 32);
  const reset = await show(1, 'downloads');
  await reset.waitForSelector('section:not([hidden])');
  assert.notEqual(await reset.evaluate(() => document.documentElement.dataset.theme), 'dark');
  await reset.close();
  const change = await show(0, 'setup');
  await change.waitForSelector('input', { timeout: 5000 });
  assert.equal(await change.inputValue('input'), url);
  const next = url.replace('/console', '/');
  await change.fill('input', next);
  await change.click('button[type=submit]');
  const selectedPage = () =>
    client
      .context()
      .pages()
      .find((p) => p.url() === next);
  await expect.poll(() => !!selectedPage()).toBe(true);
  const reopened = selectedPage();
  assert.ok(page.isClosed());
  assert.equal(await reopened.evaluate(() => localStorage.getItem('mar-test-profile')), 'selected');
  if (process.platform === 'win32') assert.equal(await offset(), 32);
  const switchTo = async (target) => {
    const setup = await show(0, 'setup');
    await setup.fill('input', target);
    await setup.click('button[type=submit]');
    const find = () =>
      client
        .context()
        .pages()
        .find((p) => p.url() === target);
    await expect.poll(() => Boolean(find())).toBe(true);
    return find();
  };
  await client.evaluate(({ dialog }) => {
    dialog.showMessageBoxSync = ({ message }) => {
      globalThis.permissionPrompt = message;
      return 0;
    };
  });
  const other = await switchTo(next + 'other/console');
  assert.notEqual(
    await other.evaluate(() => {
      localStorage.setItem('mar.workbench.system-notifications.v1.test', 'true');
      return Notification.permission;
    }),
    'granted'
  );
  assert.notEqual(await other.evaluate(() => Notification.requestPermission()), 'granted');
  assert.equal(
    await client.evaluate(() => globalThis.permissionPrompt.split('\n').at(-1)),
    next + 'other/'
  );
  const original = await switchTo(next + 'index.html');
  assert.equal(await original.evaluate(() => Notification.permission), 'granted');
  const denied = await switchTo(next + 'other/console');
  assert.notEqual(await denied.evaluate(() => Notification.permission), 'granted');
  await client.evaluate(({ dialog }) => {
    dialog.showMessageBoxSync = () => 1;
  });
  assert.equal(await denied.evaluate(() => Notification.requestPermission()), 'granted');
  await client.evaluate(({ dialog }) => {
    dialog.showMessageBoxSync = () => 0;
  });
  for (const target of [url, next + 'other/']) {
    const restored = await switchTo(target);
    assert.equal(await restored.evaluate(() => Notification.permission), 'granted');
    assert.equal(await restored.evaluate(() => Notification.requestPermission()), 'granted');
  }
});
import { createServer as secureServer } from 'node:https';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
test(
  'self-signed MAR server, direct download and restart use the selected profile',
  { timeout: 45000 },
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), 'desktop-'));
    t.after(() => rm(temp, { recursive: true, force: true }));
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-keyout',
        'key.pem',
        '-out',
        'cert.pem',
        '-days',
        '1',
        '-nodes',
        '-subj',
        '/CN=localhost'
      ],
      { cwd: temp, stdio: 'ignore' }
    );
    const server = secureServer(
      { key: await readFile(join(temp, 'key.pem')), cert: await readFile(join(temp, 'cert.pem')) },
      (req, res) => {
        if (req.url === '/worker.js') {
          res.setHeader('Content-Type', 'text/javascript');
          res.end('self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()))');
          return;
        }
        if (req.url === '/slow') {
          res.setHeader('Content-Disposition', 'attachment; filename="slow.txt"');
          res.setHeader('Content-Type', 'application/octet-stream');
          res.write(Buffer.alloc(8192));
          return;
        }
        if (req.url === '/file') {
          res.setHeader('Content-Disposition', 'attachment; filename="result.txt"');
          res.end('sample');
          return;
        }
        res.setHeader('content-type', 'text/html');
        res.end(
          '<title>Self signed</title><a href="/file">Save</a><a href="/slow" id="slow">Slow</a>'
        );
      }
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const id = randomUUID(),
      url = 'https://127.0.0.1:' + server.address().port + '/console';
    const start = () =>
      _electron.launch({
        executablePath: createRequire(import.meta.url)('electron'),
        args: [resolve(import.meta.dirname, '..')],
        env: { ...process.env, MAR_TEST_RUN_ID: id },
        timeout: 10000
      });
    const client = await start();
    const dir = await client.evaluate(({ app }) => app.getPath('userData'));
    t.after(async () => {
      await client.close();
      if (dir.endsWith(id)) await rm(dir, { recursive: true, force: true });
    });
    const form = await client.firstWindow();
    await form.fill('input', url);
    await form.click('button[type=submit]');
    const find = async () => {
      await client.evaluate(async ({ webContents }, url) => {
        const w = webContents
          .getAllWebContents()
          .find((c) => c.getURL() === url || c.isLoadingMainFrame());
        if (w?.isLoadingMainFrame()) await new Promise((r) => w.once('did-stop-loading', r));
      }, url);
      return client
        .context()
        .pages()
        .find((p) => p.url() === url);
    };
    const page = await find();
    assert.ok(page);
    await page.waitForSelector('a', { timeout: 5000 });
    await client.evaluate(
      ({ webContents }, [url, path]) => {
        webContents
          .getAllWebContents()
          .find((w) => w.getURL() === url)
          .session.once('will-download', (_, item) => item.setSavePath(path));
      },
      [url, join(temp, 'result.txt')]
    );
    await page.evaluate(() => {
      window.states = [];
      window.stopWatching = window.marDesktop.watchDownloads((state) => window.states.push(state));
    });
    await expect
      .poll(() => page.evaluate(() => window.states[0]))
      .toEqual({ active: false, failed: false });
    await page.click('a[href="/file"]');
    await expect
      .poll(() => page.evaluate(() => window.states.at(-1)))
      .toEqual({ active: false, failed: false, event: 'completed' });
    assert.deepEqual(await page.evaluate(() => window.states[1]), {
      active: true,
      failed: false,
      event: 'start'
    });
    await client.evaluate(({ Menu }) =>
      Menu.getApplicationMenu().items[0].submenu.items[1].click()
    );
    const downloads = await client.waitForEvent('window', { timeout: 2000 }).catch(() =>
      client
        .context()
        .pages()
        .find((p) => p.url().endsWith('#downloads'))
    );
    await downloads.waitForSelector('article[data-state=completed]', { timeout: 5000 });
    const icon = downloads.locator('article[data-state=completed] img');
    await expect(icon).toHaveAttribute('src', /^data:image\/png;base64,/);
    assert.equal(await icon.evaluate((image) => image.naturalWidth > 0), true);
    assert.equal(await downloads.evaluate(() => window.localDesktop.icon(-1)), undefined);
    assert.equal(await readFile(join(temp, 'result.txt'), 'utf8'), 'sample');
    await rm(join(temp, 'result.txt'));
    await downloads.locator('article[data-state=completed] button').click();
    await downloads.waitForSelector('#status:not(:empty)', { timeout: 5000 });
    await client.evaluate(
      ({ webContents }, [url, path]) =>
        webContents
          .getAllWebContents()
          .find((w) => w.getURL() === url)
          .session.once('will-download', (_, item) => item.setSavePath(path)) && true,
      [url, join(temp, 'slow.txt')]
    );
    await client.evaluate(({ app }) => {
      app.getFileIcon = async () => {
        throw new Error('Icon handler unavailable');
      };
    });
    await page.click('#slow', { noWaitAfter: true });
    await expect
      .poll(() => page.evaluate(() => window.states.at(-1)))
      .toEqual({ active: true, failed: false, event: 'start' });
    await downloads.locator('article[data-state=progressing] button').click({ timeout: 5000 });
    await downloads.waitForSelector('article[data-state=cancelled]', { timeout: 5000 });
    await expect(downloads.locator('article[data-state=cancelled] i')).toHaveCSS(
      'mask-image',
      /data:image\/svg/
    );
    await expect
      .poll(() => page.evaluate(() => window.states.at(-1)))
      .toEqual({ active: false, failed: false });
    // Inject the terminal interruption deterministically; the preceding tasks use real transfers.
    await client.evaluate(({ webContents }, address) => {
      const source = webContents.getAllWebContents().find((w) => w.getURL() === address);
      source.session.emit(
        'will-download',
        {},
        {
          getFilename: () => 'interrupted.txt',
          getTotalBytes: () => 30,
          getReceivedBytes: () => 12,
          on: () => {},
          once: (_, done) => queueMicrotask(() => done({}, 'interrupted'))
        },
        source
      );
    }, url);
    await expect
      .poll(() => page.evaluate(() => window.states.at(-1)))
      .toEqual({ active: false, failed: true });
    await page.evaluate(() => {
      window.stopWatching();
      window.states = [];
      window.stopWatching = window.marDesktop.watchDownloads((s) => window.states.push(s));
    });
    await expect
      .poll(() => page.evaluate(() => window.states[0]))
      .toEqual({ active: false, failed: true });
    await client.evaluate(({ Menu }) =>
      Menu.getApplicationMenu().items[0].submenu.items[1].click()
    );
    await expect
      .poll(() => page.evaluate(() => window.states.at(-1)))
      .toEqual({ active: false, failed: false });
    await page.evaluate(() => window.stopWatching());
    await downloads.close();
    await page.bringToFront();
    await client.evaluate(({ dialog }) => {
      dialog.showMessageBoxSync = () => 1;
    });
    assert.equal(await page.evaluate(() => Notification.requestPermission()), 'granted');
    assert.equal(await page.evaluate(() => Notification.permission), 'granted');
    assert.equal(
      await page.evaluate(async () => {
        const bounded = (promise, stage) =>
          Promise.race([
            promise,
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('Worker timed out: ' + stage)), 8000)
            )
          ]);
        await bounded(navigator.serviceWorker.register('/worker.js'), 'register');
        const worker = await bounded(navigator.serviceWorker.ready, 'activate');
        if (window.marDesktop.pageNotifications) {
          const toast = new Notification('MAR Desktop', {
            body: 'Notification check',
            silent: true
          });
          try {
            await bounded(
              new Promise((ok, fail) => {
                toast.onshow = () => ok(true);
                toast.onerror = () => fail(new Error('Notification delivery failed'));
              }),
              'page display'
            );
          } finally {
            toast.close();
          }
        } else await bounded(worker.getNotifications(), 'list');
        return !!worker.active && typeof worker.showNotification === 'function';
      }),
      true
    );
    await client.close();
    // Start a fresh native process without a debugger attaching mid-navigation.
    const probe = join(temp, 'restart.cjs');
    const displayed = join(temp, 'restart-displayed');
    const verifyDisplay = () =>
      new Promise((resolve) => {
        if (Notification.permission !== 'granted') return resolve(false);
        const toast = new Notification('MAR Desktop', { body: 'Restart check', silent: true });
        toast.onshow = () => {
          toast.close();
          resolve(true);
        };
        toast.onerror = () => resolve(false);
      });
    await writeFile(
      probe,
      `
      const {app,dialog}=require('electron');
      dialog.showMessageBoxSync=()=>0;
      app.on('web-contents-created',(_,web)=>web.on('did-finish-load',async()=>{
        if(web.getURL()!==${JSON.stringify(url)}||web.getTitle()!=='Self signed')return;
        const delivered=await web.executeJavaScript(${JSON.stringify('(' + verifyDisplay.toString() + ')()')});
        if(!delivered)return app.exit(2);
        require('node:fs').writeFileSync(${JSON.stringify(displayed)},'shown');
        app.quit();
      }));
      require(${JSON.stringify(fileURLToPath(new URL('../dist/main.cjs', import.meta.url)))});`
    );
    const process2 = spawn(
      createRequire(import.meta.url)('electron'),
      [...(process.platform === 'linux' ? ['--no-sandbox'] : []), probe],
      {
        env: { ...process.env, MAR_TEST_RUN_ID: id },
        timeout: 12000,
        stdio: ['ignore', 'ignore', 'inherit']
      }
    );
    const [code, signal] = await once(process2, 'exit');
    assert.equal(code, 0, signal ?? 'Cold start failed');
    assert.equal(await readFile(displayed, 'utf8'), 'shown');
  }
);
