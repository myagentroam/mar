import { selectMobileMode } from './support/mobile-mode.js';
import type { MiniAppFrame } from './support/mini-app-runtime.js';
import { acquireSandboxMarapp } from '../../mar-node/src/service/sandbox-marapp.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { test as base, expect } from '@playwright/test';
import { playwrightAdminPassword } from '../support/initial-admin-password.js';
import { zip } from '../../packages/server-core/test/support/connector-zip.js';

// Scope account recovery to the fixture so even a failed journey releases the login.
const test = base.extend<{
  owner: { password: string; origin: string; headers: () => Promise<Record<string, string>> };
}>({
  owner: async ({ page, baseURL }, use) => {
    const request = page.request;
    const origin = new URL(baseURL!).origin;

    const password = randomUUID() + 'aA1!';
    const initial = playwrightAdminPassword();
    const login = await request.post('/api/auth/login', {
      data: { username: 'admin', password: initial }
    });
    expect(login.ok()).toBe(true);
    const changed = await request.post('/api/auth/change-password', {
      headers: { origin, 'x-csrf-token': (await login.json()).csrfToken },
      data: { currentPassword: initial, password }
    });
    expect(changed.ok()).toBe(true);
    async function headers() {
      const csrf = await request.post('/api/auth/csrf', { headers: { origin } });
      return { origin, 'x-csrf-token': (await csrf.json()).csrfToken };
    }
    try {
      await use({ password, origin, headers });
    } finally {
      const restored = await request.post('/api/auth/change-password', {
        headers: await headers(),
        data: { currentPassword: password, password: initial }
      });
      expect(restored.ok()).toBe(true);
    }
  }
});

test.describe('Mobile launcher', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test('Dismisses on outside taps and keyboard clicks but not inside actions', async ({
    page,
    owner
  }) => {
    await page.goto(owner.origin + '/console');
    const trigger = page
      .locator('.activity-rail')
      .getByRole('button', { name: 'MAR 应用', exact: true });
    const launcher = page.locator('.mini-app-launcher');
    const activity = page.locator('.activity-center-trigger');
    await trigger.tap();
    await launcher.getByPlaceholder('搜索应用').tap();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await page.touchscreen.tap(195, 740);
    await expect(launcher).toBeHidden();
    await trigger.tap();
    await expect(launcher).toBeVisible();
    await trigger.press('Enter');
    await expect(launcher).toBeHidden();
    await trigger.press('Enter');
    await expect(launcher).toBeVisible();
    await activity.press('Enter');
    await expect(activity).toHaveAttribute('aria-expanded', 'true');
    await expect(launcher).toBeHidden();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });
});

test('Launcher distinguishes an empty catalog from an unmatched search', async ({
  page,
  owner
}) => {
  await page.route('**/api/experimental/apps', (route) => route.fulfill({ json: { items: [] } }));
  await page.goto(owner.origin + '/console');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => {
    document.addEventListener('transitionrun', (event) => {
      if (event.propertyName !== 'opacity' || !(event.target instanceof HTMLElement)) return;
      if (!event.target.matches('[popover]:has(.mini-app-launcher)')) return;
      document.body.dataset.launcherMotion = event.target.inert ? 'exit' : 'enter';
      if (event.target.inert)
        document.body.dataset.exitFilter = event.target.querySelector('input')?.value;
    });
  });
  const emptyLauncher = page.locator('.mini-app-launcher');
  await page
    .locator('.activity-rail')
    .getByRole('button', { name: 'MAR 应用', exact: true })
    .click();
  const emptySearch = emptyLauncher.getByPlaceholder('搜索应用');
  const status = emptyLauncher.getByRole('status');
  await expect(status).toHaveText('没有已启用的发布版');
  await expect(status).toHaveCSS('text-align', 'center');
  await emptySearch.fill('   ');
  await expect(status).toHaveText('没有已启用的发布版');
  await emptySearch.fill('Example');
  await expect(status).toHaveText('没有匹配的应用');
  await expect(page.locator('body')).toHaveAttribute('data-launcher-motion', 'enter');
  await emptySearch.clear();
  await expect(status).toHaveText('没有已启用的发布版');
  await emptySearch.fill('Example');
  await page.keyboard.press('Escape');
  await expect(emptyLauncher).toBeHidden();
  await expect(page.locator('body')).toHaveAttribute('data-exit-filter', 'Example');
  await expect(page.locator('body')).toHaveAttribute('data-launcher-motion', 'exit');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page
    .locator('.activity-rail')
    .getByRole('button', { name: 'MAR 应用', exact: true })
    .click();
  await expect(emptyLauncher).toBeVisible();
  await expect(emptySearch).toHaveValue('');
  expect(
    await emptyLauncher.evaluate((el) => el.closest('[popover]')!.getAnimations().length)
  ).toBe(0);
});

test('Mini App imports, pins a running snapshot, rejects stale edits and serves new openings from the current release', async ({
  page,
  browser,
  baseURL,
  owner
}) => {
  const request = page.request;
  const { password, origin, headers } = owner;
  const api = '/api/experimental/apps';
  const auth = await headers();
  const creationId = randomUUID();
  const upload = (v: string) => ({
    headers: { ...auth, 'content-type': 'application/zip' },
    data: zip([
      ['index.html', v],
      [
        'brand.svg',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14" fill="#cc3311"/></svg>'.replace(
          '#cc3311',
          v === 'next' ? '#114488' : '#cc3311'
        )
      ],
      [
        'app.json',
        JSON.stringify({
          name: v === 'next' ? 'Config 2' : 'Config',
          icon: 'brand.svg',
          ...(v === 'next' ? { iconMode: 'template' } : {}),
          chat: v === 'next',
          settings: {
            key: { type: 'secret', required: true },
            flag: { type: 'boolean', default: true }
          }
        })
      ],
      ['version.json', JSON.stringify(v)]
    ])
  });
  const url = api + '?creationId=' + creationId;
  expect(
    (
      await request.post(url, {
        ...upload('first'),
        headers: { origin, 'content-type': 'application/zip' }
      })
    ).status()
  ).toBe(403);
  const saved = await request.post(url, upload('first'));
  expect(saved.ok(), String(saved.status())).toBe(true);
  const first = await saved.json();
  expect(first.publishedSnapshotId).toBeNull();
  expect(await (await request.post(url, upload('first'))).json()).toEqual(first);
  expect((await request.post(url, upload('other'))).status()).toBe(409);
  const app = api + '/' + first.appId;
  const iconUrl = app + '/icon?v=' + first.draftSnapshotId;
  for (const [suffix, size] of [
    ['', 180],
    ['&size=48', 48],
    ['&size=96', 96]
  ] as const) {
    const icon = await request.get(iconUrl + suffix);
    expect(icon.headers()['content-type']).toBe('image/png');
    expect((await icon.body()).readUInt32BE(16)).toBe(size);
  }
  expect((await request.get(iconUrl + '&size=4096')).status()).toBe(400);
  const publish = (snapshotId: string, expectedPublishedSnapshotId: string | null) =>
    request.post(app + '/publish', {
      headers: auth,
      data: { snapshotId, expectedPublishedSnapshotId }
    });
  const launch = () => request.post(app + '/runtime', { headers: auth, data: {} });
  expect((await launch()).status()).toBe(409);
  expect((await publish(first.draftSnapshotId, null)).ok()).toBe(true);
  // Retry after a lost first publish response, still fenced by the draft ID.
  expect((await publish(first.draftSnapshotId, null)).ok()).toBe(true);
  const installPath = '/apps/' + first.appId + '/';
  const signedOut = await browser.newPage({ baseURL: baseURL! });
  try {
    expect((await signedOut.request.get(iconUrl + '&size=48')).status()).toBe(401);
    await signedOut.goto(installPath + '#/record/5');
    await expect(signedOut).toHaveURL(
      new RegExp('/console[?]miniApp=' + first.appId + '#/record/5$')
    );
    await expect(signedOut.getByRole('textbox', { name: '账户' })).toBeVisible();
    const authResult = await signedOut.request.post('/api/auth/login', {
      data: { username: 'admin', password }
    });
    expect(authResult.ok()).toBe(true);
    // API login changes the cookie, not the loaded page. Navigating to the
    // same fragment can stay in the signed-out document without bootstrapping.
    await signedOut.reload();
    await expect(signedOut.frameLocator('iframe').locator('body')).toHaveText('first', {
      timeout: 15000
    });
    expect(
      await signedOut
        .frameLocator('iframe')
        .locator('body')
        .evaluate(() => location.hash)
    ).toBe('#/record/5');
  } finally {
    await signedOut.close();
  }
  const manifest = await request.get(installPath + 'manifest.webmanifest');
  const installed = await manifest.json();
  expect(installed.icons[0].src).toContain(installPath + 'icons/192.png?v=');
  const image = await request.get(installed.icons[0].src);
  expect(image.headers()['content-type']).toBe('image/png');
  expect((await image.body()).readUInt32BE(16)).toBe(192);
  expect(installed).toMatchObject({
    name: 'Config',
    id: installPath,
    start_url: installPath,
    scope: installPath
  });
  const shell = await request.get(installPath.slice(0, -1));
  expect(new URL(shell.url()).pathname).toBe(installPath);
  const html = await shell.text();
  expect(html).toContain('<title>Config</title>');
  expect(html.match(/rel="manifest"/g)).toHaveLength(1);
  expect(html).toContain('href="./manifest.webmanifest"');
  const run = await (await launch()).json();
  const resource = (entry: string) =>
    request.get(new URL('version.json', new URL(entry, origin)).href);
  expect(await (await resource(run.entry)).json()).toBe('first');
  const preview = await request.post(app + '/preview', {
    headers: auth,
    data: { snapshotId: first.draftSnapshotId }
  });
  expect(preview.ok()).toBe(true);
  const token = new URL((await preview.json()).url, origin).hash.slice('#preview='.length);
  const redeem = () => request.post(app + '/runtime', { data: { token } });
  const attempts = await Promise.all([redeem(), redeem()]);
  expect(attempts.map((r) => r.status()).sort()).toEqual([200, 403]);
  const trial = await attempts.find((r) => r.ok())!.json();
  const data = (r: typeof run) => '/api/experimental/app-runtime/' + r.runtimeId + '/data';
  const key = 'notes/%_x';
  const item = (r: typeof run) => data(r) + '?key=' + encodeURIComponent(key);
  const creds = (r: typeof run) => ({ 'x-mar-app-runtime': r.credential });
  expect((await request.get(item(run), { headers: creds(trial) })).status()).toBe(403);
  const get = async (r: typeof run) => (await request.get(item(r), { headers: creds(r) })).json();
  const empty = await get(run);
  expect(empty).toMatchObject({ exists: false, value: null });
  const put = (r: typeof run, value: unknown, ifRevision: number) =>
    request.put(item(r), { headers: creds(r), data: { value, ifRevision } });
  const written = await put(trial, null, empty.revision);
  expect(written.ok()).toBe(true);
  const rev = (await written.json()).revision;
  expect(await get(run)).toMatchObject({ exists: true, value: null, revision: rev });
  const changes = await Promise.all([put(run, 'A', rev), put(trial, 'B', rev)]);
  expect(changes.map((r) => r.status()).sort()).toEqual([200, 409]);
  const latest = await get(run);
  const list = await request.get(data(run) + '?prefix=notes%2F%25&includeValues=true', {
    headers: creds(run)
  });
  expect((await list.json()).items).toEqual([
    { key, value: latest.value, revision: latest.revision, updatedAt: latest.updatedAt }
  ]);
  const remove = () =>
    request.delete(item(trial), { headers: creds(trial), data: { ifRevision: latest.revision } });
  expect((await remove()).ok()).toBe(true);
  const deleted = await get(run);
  expect(deleted.exists).toBe(false);
  expect(deleted.revision).toBeGreaterThan(rev);
  expect((await put(run, 'late', rev)).status()).toBe(409);
  const stream = page
    .waitForEvent('websocket', (ws) => ws.url().includes('/app-runtime/'))
    .then((ws) =>
      ws.waitForEvent('framereceived', { timeout: 5000 }).then(
        () => true,
        () => false
      )
    );
  await page.goto('/apps/' + first.appId + '/');
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('body')).toHaveText('first');
  expect(await stream).toBe(true);
  const entryBody = frame.locator('body');
  expect(
    await entryBody.evaluate(async () =>
      (window as MiniAppFrame).mar.app.open({ path: '#/notes/123' })
    )
  ).toEqual({ status: 'navigated' });
  await expect.poll(() => entryBody.evaluate(() => location.hash)).toBe('#/notes/123');
  expect(
    await entryBody.evaluate(async () =>
      (window as MiniAppFrame).mar.app
        .open({ path: 'https://example.invalid/' })
        .catch((e: Error & { code: string }) => e.code)
    )
  ).toBe('INVALID_PATH');
  await entryBody.evaluate(async () => {
    const store = (window as MiniAppFrame).mar.app.store;
    await store.set(
      '$indicator',
      { text: '3' },
      { ifRevision: (await store.get('$indicator')).revision }
    );
  });
  expect((await (await request.get(app, { headers: auth })).json()).indicator).toMatchObject({
    text: '3'
  });
  const appBody = frame.locator('body');
  await appBody.evaluate(() => {
    const { store } = (window as MiniAppFrame).mar.app;
    const stop = store.watch('notes/', (event) => {
      document.body.dataset.event = event.type;
      if (event.type === 'change') {
        document.body.dataset.key = event.key;
        stop();
        stop();
      }
    });
  });
  await expect(appBody).toHaveAttribute('data-event', 'resync');
  expect((await put(run, 'other window', deleted.revision)).ok()).toBe(true);
  await expect(appBody).toHaveAttribute('data-key', key);
  expect(
    await appBody.evaluate(() => (window as MiniAppFrame).mar.app.context.get())
  ).toMatchObject({
    surface: 'standalone',
    mode: 'published',
    apiRevision: 1
  });
  await expect(appBody).toHaveAttribute('data-event', 'change');
  const savedByScript = await frame.locator('body').evaluate(async () => {
    const store = (window as MiniAppFrame).mar.app.store;
    const base = await store.get('example');
    await store.set('example', { ok: true }, { ifRevision: base.revision });
    return store.list('exam', { includeValues: true });
  });
  expect(savedByScript.items[0]!.value).toEqual({ ok: true });
  Object.assign(auth, await headers());
  const direct = await request.post(app + '/preview', {
    headers: auth,
    data: { snapshotId: first.draftSnapshotId }
  });
  expect(direct.ok(), String(direct.status())).toBe(true);
  await page.goto((await direct.json()).url);
  await expect(frame.locator('body')).toHaveText('first');
  await expect(page).toHaveTitle('Config · 预览');
  const previewIcon = page.locator('link[rel=icon]');
  await expect(previewIcon).toHaveAttribute('href', /^data:image\/png;base64,/);
  const firstIcon = await previewIcon.getAttribute('href');
  await expect(page.locator('link[rel=manifest]')).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe('');
  expect(
    await frame
      .locator('body')
      .evaluate(async () => (window as MiniAppFrame).mar.app.store.get('example'))
  ).toMatchObject({ exists: true, value: { ok: true } });
  await page.reload();
  await expect(frame.locator('body')).toHaveText('first');
  await expect(page).toHaveTitle('Config · 预览');
  Object.assign(auth, await headers());
  const readSettings = async () => (await request.get(app + '/settings')).json();
  const settings = await readSettings();
  expect(settings).not.toHaveProperty('chat');
  const agentUrl = '/api/experimental/app-runtime/' + run.runtimeId + '/agent';
  expect(
    (await request.get(agentUrl + '?requestId=unknown', { headers: creds(run) })).status()
  ).toBe(400);
  expect(
    (
      await request.post(agentUrl, {
        headers: creds(run),
        data: { requestId: 'blocked', text: 'blocked', callback: false }
      })
    ).status()
  ).toBe(400);
  const patch = () =>
    request.patch(app + '/settings', {
      headers: auth,
      data: {
        snapshotId: settings.snapshotId,
        revision: settings.revision,
        changes: { flag: false, key: 'test-only-value' }
      }
    });
  expect((await patch()).ok()).toBe(true);
  expect((await patch()).status()).toBe(409);
  expect(JSON.stringify(await readSettings())).not.toContain('test-only-value');
  expect(
    await frame
      .locator('body')
      .evaluate(async () => (window as MiniAppFrame).mar.app.config.get('flag'))
  ).toBe(false);
  expect(
    await frame
      .locator('body')
      .evaluate(async () => (window as MiniAppFrame).mar.app.config.get('key'))
  ).toBe('test-only-value');
  const issue = async (snapshotId: string) =>
    request.post(app + '/shares', { headers: auth, data: { snapshotId, days: 1 } });
  expect((await issue(randomUUID())).status()).toBe(409);
  const shared = await (await issue(first.draftSnapshotId)).json();
  const another = await (await issue(first.draftSnapshotId)).json();
  const guest = await browser.newPage({ baseURL: baseURL! });
  try {
    expect(
      (await guest.request.post(app + '/runtime', { data: { shareId: shared.id } })).status()
    ).toBe(403);
    const path = installPath + 'shares/' + shared.id + '/';
    await guest.goto(path);
    await expect(guest.locator('iframe')).toHaveCount(0);
    await expect(guest.locator('link[rel=manifest]')).toHaveCount(0);
    const input = guest.locator('input[type=password]');
    await input.fill(shared.password === '111111' ? '222222' : '111111');
    await guest.locator('button[type=submit]').click();
    await expect(guest.getByRole('alert')).toBeVisible();
    await expect(guest.locator('link[rel=icon]')).toHaveAttribute('href', '/icons/mini-app-32.png');
    await input.fill(shared.password);
    await guest.locator('button[type=submit]').click();
    const document = guest.frameLocator('iframe').locator('body');
    await expect(document).toHaveText('first');
    await expect(guest).toHaveTitle('Config');
    await expect(guest.locator('link[rel=icon]')).toHaveAttribute('href', firstIcon!);
    expect(new URL(guest.url()).pathname).toBe(path);
    expect(new URL(guest.url()).search).toBe('');
    expect(
      await document.evaluate(async () => (window as MiniAppFrame).mar.app.config.get('flag'))
    ).toBe(false);
    expect((await guest.request.get(api)).status()).toBe(401);
    expect((await request.delete(app + '/shares/' + shared.id, { headers: auth })).status()).toBe(
      204
    );
    await expect(guest.getByRole('alert')).toBeVisible({ timeout: 6000 });
    const use = (grant: typeof shared) =>
      guest.request.post(app + '/runtime', {
        data: { shareId: grant.id, password: grant.password }
      });
    expect((await use(shared)).status()).toBe(403);
    expect((await use(another)).ok()).toBe(true);
    expect(
      await frame
        .locator('body')
        .evaluate(async () => (window as MiniAppFrame).mar.app.config.get('flag'))
    ).toBe(false);
  } finally {
    await guest.close();
  }
  const ui = await request.post(api + '?creationId=' + randomUUID(), {
    ...upload('ui'),
    data: zip([
      [
        'index.html',
        `<!doctype html><div id="template"><mar-button @click="number++">Click {{number}}</mar-button></div><div id="render"></div><script type="module">import {createApp,h,MarButton} from 'mar:ui';createApp({data:()=>({number:0})}).mount('#template');createApp({render:()=>h(MarButton,{onClick:async()=>{document.body.dataset.answer=String(await mar.app.ui.confirm({title:'Check',message:'Continue?',confirmText:'Proceed'}))}},()=> 'Open modal')}).mount('#render')</script>`
      ],
      ['app.json', '{"name":"Controls"}']
    ])
  });
  const demo = await ui.json();
  const ticket = await request.post(api + '/' + demo.appId + '/preview', {
    headers: auth,
    data: { snapshotId: demo.draftSnapshotId }
  });
  await page.goto((await ticket.json()).url);
  await expect(page.locator('link[rel="manifest"]')).toHaveCount(0);
  await frame.getByRole('button', { name: 'Click 0' }).click({ timeout: 15000 });
  await expect(frame.getByRole('button', { name: 'Click 1' })).toBeVisible();
  await frame.getByRole('button', { name: 'Open modal' }).click();
  await expect(frame.getByRole('dialog')).toBeVisible();
  expect(
    await appBody.evaluate(async () =>
      (window as MiniAppFrame).mar.app.ui
        .prompt({ title: 'Second' })
        .catch((error: Error & { code: string }) => error.code)
    )
  ).toBe('UI_BUSY');
  await frame.getByRole('button', { name: 'Proceed' }).click({ timeout: 5000 });
  await expect(appBody).toHaveAttribute('data-answer', 'true');
  const save = () =>
    request.post(
      app + '/snapshots?expectedDraftSnapshotId=' + first.draftSnapshotId,
      upload('next')
    );
  const edits = await Promise.all([save(), save()]);
  expect(edits.filter((r) => r.ok())).toHaveLength(1);
  expect(edits.some((r) => r.status() === 409)).toBe(true);
  const next = await edits.find((r) => r.ok())!.json();
  const draftPreview = await request.post(app + '/preview', {
    headers: auth,
    data: { snapshotId: next.draftSnapshotId }
  });
  await page.goto((await draftPreview.json()).url);
  await expect(page).toHaveTitle('Config 2 · 预览');
  await expect(page.getByRole('status')).toHaveCount(0);
  expect(await page.locator('iframe').boundingBox()).toEqual({
    x: 0,
    y: 0,
    ...page.viewportSize()
  });
  await expect(previewIcon).toHaveAttribute('href', /^data:image\/png;base64,/);
  expect(await previewIcon.getAttribute('href')).not.toBe(firstIcon);
  expect(await (await request.get(installPath + 'manifest.webmanifest')).json()).toEqual(installed);
  expect((await publish(first.draftSnapshotId, first.draftSnapshotId)).status()).toBe(409);
  expect((await publish(next.draftSnapshotId, first.draftSnapshotId)).ok()).toBe(true);
  const updated = await (await request.get(installPath + 'manifest.webmanifest')).json();
  expect(updated.name).toBe('Config 2');
  expect(updated.icons[0].src).not.toBe(installed.icons[0].src);
  const history = await request.post(app + '/preview', {
    headers: auth,
    data: { snapshotId: first.draftSnapshotId }
  });
  await page.goto((await history.json()).url);
  await expect(page).toHaveTitle('Config · 预览');
  await expect(previewIcon).toHaveAttribute('href', firstIcon!);
  expect(await (await resource(run.entry)).json()).toBe('first');
  expect(await (await resource((await (await launch()).json()).entry)).json()).toBe('next');
  await page.goto(new URL('/console?view=management&management=mini-apps', owner.origin).href);
  const manager = page.getByTestId('mini-app-management');
  await expect(manager).toBeVisible({ timeout: 15000 });
  await manager
    .getByRole('row')
    .filter({ hasText: 'Config' })
    .getByRole('button', { name: '配置', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('关联对话', { exact: true })).toBeVisible();
  await expect(dialog.getByText('已配置', { exact: true })).toBeVisible();
  await expect(dialog.locator('input[type=password]')).toHaveValue('');
  await dialog.getByRole('button', { name: '取消' }).click();
  const controls = manager.getByRole('row').filter({ hasText: 'Controls' });
  const chooser = page.waitForEvent('filechooser');
  const details = page.getByRole('dialog', { name: '应用详情' });
  await controls.getByRole('button', { name: 'Controls', exact: true }).press('Enter');
  await details.getByRole('button', { name: '更新 ZIP' }).click();
  await dialog.getByRole('button', { name: '选择 ZIP 文件' }).click();
  await (
    await chooser
  ).setFiles({
    name: 'separate.zip',
    mimeType: 'application/zip',
    buffer: zip([
      ['index.html', 'Separate'],
      ['app.json', JSON.stringify({ name: 'Separate draft' })]
    ])
  });
  await expect(dialog.getByRole('link', { name: '下载 ZIP' })).toBeVisible();
  await dialog.getByRole('button', { name: '另存为新应用' }).click();
  await expect(manager.getByRole('row').filter({ hasText: 'Separate draft' })).toBeVisible();
  await expect(controls).toBeVisible();
  await details.getByText('关闭', { exact: true }).click();
  expect((await (await request.get(api + '/' + demo.appId)).json()).draftSnapshotId).toBe(
    demo.draftSnapshotId
  );
  await manager.getByRole('button', { name: '导入 ZIP', exact: true }).click();
  const importAction = dialog.getByRole('button', { name: '导入 ZIP', exact: true });
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'broken.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from('invalid')
  });
  await importAction.click();
  await expect(dialog.getByRole('alert')).toContainText('ZIP');
  const importChooser = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: '选择 ZIP 文件' }).click();
  await (
    await importChooser
  ).setFiles({
    name: 'sample.zip',
    mimeType: 'application/zip',
    buffer: zip([
      [
        'app.json',
        JSON.stringify({
          name: 'Example',
          app: { entry: 'index.html' },
          widget: { entry: 'index.html' }
        })
      ],
      ['index.html', 'Widget content']
    ])
  });
  await expect(manager.getByRole('row').filter({ hasText: 'Example' })).toHaveCount(0);
  // Lose only the response: the original create already reached the server.
  const creations: string[] = [];
  await page.route(
    '**/api/experimental/apps?creationId=*',
    async (route) => {
      creations.push(route.request().url());
      if (creations.length === 1) {
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort();
      } else await route.continue();
    },
    { times: 2 }
  );
  await importAction.click();
  await dialog.getByRole('button', { name: '重试导入' }).click();
  await expect(dialog).not.toBeVisible();
  expect(creations).toHaveLength(2);
  expect(creations[1]).toBe(creations[0]);
  const row = manager.getByRole('row').filter({ hasText: 'Example' });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: '发布', exact: true }).click();
  await dialog.getByRole('button', { name: '发布', exact: true }).click();
  const launcher = page
    .locator('.activity-rail')
    .getByRole('button', { name: 'MAR 应用', exact: true });
  await expect(row.getByText('已发布', { exact: true })).toBeVisible();

  await expect(manager.getByRole('button', { name: '固定', exact: true })).toHaveCount(0);
  const railPins = page.locator('.activity-rail .mini-app-pin');
  const grid = page.locator('.mini-app-launcher');
  const tiles = grid.locator('.mini-app-tile');
  const appMenu = async (name: string, action: string) => {
    const menuButton = grid.getByRole('button', { name: name + '的更多操作' });
    if (!(await menuButton.count()))
      await grid.getByRole('button', { name: '编辑', exact: true }).click();
    await menuButton.click();
    await page.getByRole('menuitem', { name: action, exact: true }).press('Enter');
  };
  await launcher.click();
  await expect(grid.getByRole('link', { name: '管理' })).toHaveCount(0);
  const search = grid.getByPlaceholder('搜索应用');
  await search.fill('Example');
  await expect(tiles).toHaveCount(1);
  await search.clear();
  await appMenu('Example', '固定');
  await expect(railPins).toHaveCount(1);
  await appMenu('Config 2', '固定');
  await expect(railPins).toHaveCount(2);
  await expect(railPins.first()).toHaveAttribute('aria-label', /^Example/);
  await appMenu('Config 2', '固定上移');
  await expect(railPins.first()).toHaveAttribute('aria-label', /^Config 2/);
  await expect(tiles.first()).toContainText('Config 2');
  const selectedSize = (image: import('@playwright/test').Locator) =>
    image.evaluate((img: HTMLImageElement) =>
      img.naturalWidth ? new URL(img.currentSrc).searchParams.get('size') : null
    );
  const dpr = await page.evaluate(() => devicePixelRatio);
  const expectedSize = (width: number) =>
    String([32, 48, 64, 96, 180].find((size) => size >= width * dpr) ?? 180);
  await expect.poll(() => selectedSize(tiles.first().locator('img'))).toBe(expectedSize(48));

  await tiles.first().locator('a').dragTo(tiles.nth(1).locator('a'));
  await expect(railPins.first()).toHaveAttribute('aria-label', /^Example/);
  await page.keyboard.press('Escape');
  await railPins.first().dragTo(railPins.last());
  await expect(railPins.first()).toHaveAttribute('aria-label', /^Config 2/);
  await page.reload();
  await expect(manager).toBeVisible();
  await expect(railPins.first()).toHaveAttribute('aria-label', /^Config 2/);
  // Before reload the browser can reuse the larger candidate from the open grid.
  await expect.poll(() => selectedSize(railPins.first().locator('img'))).toBe(expectedSize(24));
  const pinMask = railPins.first().locator('.mask');
  for (const forcedColors of ['active', 'none'] as const) {
    await page.emulateMedia({ forcedColors });
    await expect(pinMask).toHaveCSS(
      'background-color',
      await railPins.first().evaluate((el) => getComputedStyle(el).color)
    );
  }
  expect(await pinMask.evaluate((el) => getComputedStyle(el).maskImage)).toContain('/icon?v=');
  await expect(railPins.last().locator('.mask')).toHaveCount(0);
  await railPins.last().click();
  await expect(page.frameLocator('.mini-app-widget iframe').locator('body')).toHaveText(
    'Widget content'
  );
  await expect(launcher).toHaveAttribute('aria-expanded', 'false');
  await expect(railPins.last()).toHaveAttribute('aria-expanded', 'true');
  // Reopening during outside dismissal must restore the same visible document.
  const running = page.frameLocator('.mini-app-widget iframe').locator('body');
  await expect(running).toBeVisible();
  // The uploaded entry contains only text. It receives the same SDK and theme as scripted apps.
  await expect(running).toHaveText('Widget content');
  await expect(page.locator('.mini-app-widget iframe')).toBeFocused();
  expect(
    await running.evaluate(() => (window as MiniAppFrame).mar.app.context.get())
  ).toMatchObject({
    surface: 'widget',
    apiRevision: 1
  });
  await expect(running.locator('..')).toHaveAttribute('data-theme', /^(light|dark)$/);
  await running.evaluate((el) => el.append(' unsaved UI'));
  await railPins.last().evaluate((pin) => {
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    (pin as HTMLElement).click();
  });
  await expect(running).toHaveText('Widget content unsaved UI');
  await running.evaluate((el) => el.lastChild!.remove());
  await expect(running).toBeVisible();
  await railPins.last().click();
  await expect(railPins.last()).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('.mini-app-widget iframe')).toHaveCount(0);
  await railPins.last().press('Enter');
  await page.locator('.mini-app-resize').press('Escape');
  await expect(railPins.last()).toBeFocused();
  await expect(page.locator('.mini-app-widget iframe')).toHaveCount(0);
  await railPins.last().click();
  await page.locator('.mini-app-widget').getByRole('button', { name: '关闭' }).click();
  await expect(page.locator('.mini-app-widget iframe')).toHaveCount(0);
  await launcher.click();
  await appMenu('Config 2', '取消固定');
  await expect(railPins).toHaveCount(1);
  await appMenu('Example', '取消固定');
  await expect(railPins).toHaveCount(0);
  await page.keyboard.press('Escape');
  await row.getByRole('button', { name: 'Example', exact: true }).click();
  await details.getByRole('button', { name: '分享', exact: true }).click();
  const shareDialog = page.getByRole('dialog', { name: '分享' });
  const toggle = shareDialog.getByRole('radio', { name: /公开分享/ });
  await expect(toggle).not.toBeChecked();
  await shareDialog.getByText('公开分享（免密码）').click();
  await expect(toggle).toBeChecked();
  await expect(shareDialog.getByText(/任何拿到链接/)).toBeVisible();

  await shareDialog.getByRole('button', { name: '创建链接' }).click();
  const publicLink = shareDialog.getByRole('link');
  await expect(publicLink).toBeVisible();
  const href = (await publicLink.getAttribute('href'))!;
  const visitor = await browser.newPage();
  try {
    await visitor.goto(href);
    await expect(visitor.frameLocator('iframe').locator('body')).toHaveText('Widget content');
    await expect(visitor.locator('input[type=password]')).toHaveCount(0);
    await visitor
      .frameLocator('iframe')
      .locator('body')
      .evaluate(async () => {
        const { store } = (window as MiniAppFrame).mar.app;
        const current = await store.get('visitor/write');
        await store.set('visitor/write', { shared: true }, { ifRevision: current.revision });
      });
    expect((await visitor.request.get(new URL(api, href).href)).status()).toBe(401);
    await shareDialog.getByRole('button', { name: '撤销' }).click();
    await expect(publicLink).toHaveCount(1);
    await page.route('**/api/experimental/apps/*/shares', (route) => route.abort(), { times: 1 });
    await page
      .locator('.mar-message-box')
      .getByRole('button', { name: '撤销', exact: true })
      .click();
    await expect(publicLink).toHaveCount(0);
    const retryShares = shareDialog.getByRole('button', { name: '刷新' });
    await expect(retryShares).toBeVisible();
    await expect(shareDialog.getByRole('button', { name: '创建链接' })).toBeDisabled();
    await retryShares.click();
    await expect(shareDialog.getByText('暂无分享链接')).toBeVisible();
    await expect(shareDialog.getByRole('button', { name: '创建链接' })).toBeEnabled();
    await expect(visitor.getByRole('alert')).toBeVisible({ timeout: 6000 });
    await visitor.reload();
    await expect(visitor.getByRole('alert')).toBeVisible();
  } finally {
    await visitor.close();
  }
  await page.keyboard.press('Escape');
  await expect(shareDialog).not.toBeVisible();
  await details.getByRole('button', { name: '分享', exact: true }).click();
  await expect(shareDialog.getByText('Example', { exact: true })).toBeVisible();
  await shareDialog.getByText('关闭', { exact: true }).click();
  await details.getByText('关闭', { exact: true }).click();
  await manager.getByRole('button', { name: 'Config 2', exact: true }).click();
  await details.getByRole('button', { name: '分享', exact: true }).click();
  await expect(shareDialog.getByText('Config 2', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await details.getByText('关闭', { exact: true }).click();
  await launcher.click();
  const actions = grid.getByRole('button', { name: 'Example的更多操作' });
  await grid.getByRole('button', { name: '编辑', exact: true }).press('Enter');
  await page.keyboard.press('Tab');
  await expect(actions).toBeFocused();
  await actions.press('Enter');
  await expect(page.getByRole('menuitem', { name: '配置' })).toBeVisible();

  await expect(page.locator('.mini-app-widget iframe')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(actions).toBeVisible();
  await grid.getByRole('button', { name: '完成' }).click();
  await expect(actions).toHaveCount(0);
  await grid.getByRole('link', { name: 'Example', exact: true }).click();
  await expect(page.frameLocator('.mini-app-widget iframe').locator('body')).toHaveText(
    'Widget content'
  );
  page.setDefaultTimeout(4500);
  const widget = page.frameLocator('.mini-app-widget iframe').locator('body');
  expect(
    await widget.evaluate(async () => (window as MiniAppFrame).mar.app.store.get('visitor/write'))
  ).toMatchObject({ exists: true, value: { shared: true } });
  await widget.evaluate(() => {
    const ui = (window as MiniAppFrame).mar.app.ui;
    void (async () => {
      const action = await ui.actionSheet({
        title: 'Choose',
        actions: [{ id: 'edit', label: 'Rename' }]
      });
      const text = await ui.prompt({
        title: 'New title',
        value: 'old',
        confirmText: 'Save name'
      });
      const ok = await ui.confirm({
        title: 'Continue',
        message: 'Do you agree?',
        cancelText: 'Decline'
      });
      document.body.dataset.feedback = JSON.stringify([action, text, ok]);
    })().catch((error) => {
      document.body.dataset.feedback = error.code;
    });
  });
  await dialog.getByRole('button', { name: 'Rename' }).click({ timeout: 5000 });
  await dialog.getByRole('textbox').fill('');
  await dialog.getByRole('button', { name: 'Save name' }).click();
  await dialog.getByRole('button', { name: 'Decline' }).click();
  await expect(widget).toHaveAttribute('data-feedback', '["edit","",false]');
  await page.locator('.mini-app-widget').getByRole('button', { name: '关闭' }).click();
  await expect(page.locator('.mini-app-widget iframe')).toHaveCount(0);
  await launcher.click();
  await page.getByRole('link', { name: 'Example', exact: true }).click();
  await expect(widget).toHaveText('Widget content');
  await widget.evaluate(() => {
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();
    void (window as MiniAppFrame).mar.app.ui
      .confirm({ title: 'Dismiss probe', message: 'Cancel me' })
      .then((result: boolean) => (document.body.dataset.dismiss = String(result)));
  });
  await expect(dialog.getByText('Cancel me')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(widget).toHaveAttribute('data-dismiss', 'false');
  await widget.locator('input').press('Escape');
  await expect(page.locator('.mini-app-widget iframe')).toHaveCount(0);
  await expect(launcher).toBeFocused();
  await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  const personalRow = page
    .getByTestId('personal-apps')
    .getByRole('listitem')
    .filter({ hasText: 'Example' });
  await expect(manager).not.toBeAttached();
  await personalRow.getByRole('switch').press('Space');
  await expect(personalRow.getByRole('switch')).not.toBeChecked();
  await expect(personalRow).toBeVisible();
  await expect(details).not.toBeVisible();
  await page.locator('.activity-rail').getByRole('button', { name: '管理', exact: true }).click();
  await row.getByRole('button', { name: 'Example', exact: true }).click();
  await expect(details.getByRole('button', { name: '预览', exact: true })).toBeEnabled();
  await details.getByText('关闭', { exact: true }).click();
  await expect(row.getByRole('button', { name: '撤回', exact: true })).toBeVisible();
  await launcher.click();
  await expect(page.getByRole('link', { name: 'Example', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await row.getByRole('button', { name: '撤回', exact: true }).click();
  await page.locator('.mar-message-box').getByRole('button', { name: '撤回' }).click();
  await expect(row.getByRole('button', { name: '发布', exact: true })).toBeVisible();
  await expect(manager.getByRole('switch')).toHaveCount(0);
  await expect(row.getByRole('button', { name: '撤回' })).toHaveCount(0);
  await expect(row.getByRole('button', { name: '预览' })).toBeEnabled();
});

test('Official Notes restores edits, persists widget size and syncs with a mobile tab', async ({
  page,
  owner
}) => {
  const notebook = process.env['MAR_TEST_MINI_APP_NOTEBOOK'];
  test.skip(!notebook, 'Supply the official Notes ZIP with MAR_TEST_MINI_APP_NOTEBOOK');
  await page.goto(new URL('/console?view=management&management=mini-apps', owner.origin).href);
  const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
  await expect(manager).toBeVisible();
  const dialog = page.getByRole('dialog');
  const launcher = page
    .locator('.activity-rail')
    .getByRole('button', { name: 'MAR 应用', exact: true });
  await manager.getByRole('button', { name: '导入 ZIP', exact: true }).click();
  await dialog.locator('input[type=file]').setInputFiles(notebook!);
  await dialog.getByRole('button', { name: '导入 ZIP', exact: true }).click();
  const notes = manager.getByRole('row').filter({ hasText: '便签' });
  await notes.getByRole('button', { name: '发布', exact: true }).click();
  await dialog.getByRole('button', { name: '发布', exact: true }).click();
  await expect(notes.getByText('已发布', { exact: true })).toBeVisible();
  const appId = (await (await page.request.get('/api/experimental/apps')).json()).items.find(
    (item: { published?: { name: string } }) => item.published?.name === 'Notes'
  ).appId;
  for (const [language, expected] of [
    ['zh-CN', '便签'],
    ['zh,en;q=0.9', '便签'],
    ['zh;q=0,en-US', 'Notes'],
    ['en;q=0.2,zh-CN;q=1', '便签'],
    ['fr,zh;q=0.8,en;q=0.5', '便签'],
    ['en-US', 'Notes'],
    ['fr-FR', 'Notes']
  ] as const) {
    const manifest = await page.request.get(`/apps/${appId}/manifest.webmanifest`, {
      headers: { 'accept-language': language }
    });
    expect(await manifest.json()).toMatchObject({ name: expected, short_name: expected });
  }
  await page.evaluate(() => localStorage.setItem('mar.locale.v2', 'en-US'));
  await page.reload();
  await expect(manager.getByText('Notes', { exact: true })).toBeVisible();
  await page.evaluate(() => localStorage.setItem('mar.locale.v2', 'zh-CN'));
  await page.reload();
  await expect(notes).toBeVisible();
  await notes.getByRole('button', { name: '配置', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('此应用无需配置');
  await expect(dialog.getByRole('textbox')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '保存' })).toHaveCount(0);
  await dialog.getByText('关闭', { exact: true }).click();
  const openNotebook = async () => {
    await launcher.click();
    await page.locator('.mini-app-grid').getByRole('link', { name: '便签', exact: true }).click();
  };
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => {
    document.addEventListener('transitionrun', (event) => {
      if (event.propertyName !== 'opacity' || !(event.target instanceof HTMLElement)) return;
      if (event.target.matches('.mini-app-widget')) document.body.dataset.widgetMotion = 'enter';
      if (
        event.target.matches('[popover][inert]:has(.mini-app-widget iframe[inert]:not([hidden]))')
      )
        document.body.dataset.widgetMotion = 'exit';
    });
  });
  await openNotebook();
  const notebookFrame = page.frameLocator('.mini-app-widget iframe');
  const body = notebookFrame.locator('#body');
  const widgetEntry = () => page.locator('.mini-app-widget iframe').getAttribute('src');
  await expect(body).toBeEditable();
  await expect(body).toBeFocused();
  const firstEntry = await widgetEntry();
  expect(firstEntry).toMatch(/^\/api\/experimental\/app-resources\/[\w-]+\/index\.html$/);
  await expect(page.locator('body')).toHaveAttribute('data-widget-motion', 'enter');
  await expect(notebookFrame.getByText('速记', { exact: true })).toHaveCount(1);
  await expect(body).toHaveAccessibleName('速记');
  await expect(launcher).toHaveAttribute('aria-expanded', 'false');
  await expect(notebookFrame.locator('#more')).toBeHidden();
  await expect(notebookFrame.locator('footer span')).toHaveText('0/4000');
  await expect(notebookFrame.getByRole('menu')).toBeHidden();
  const selected = notebookFrame.getByRole('tab', { selected: true });
  const theme = await page.evaluate(() => {
    const sample = document.createElement('span');
    sample.style.backgroundColor = 'var(--mar-fill-selection)';
    sample.style.color = 'var(--mar-text-primary)';
    sample.style.borderColor = 'var(--mar-conversation-activity-fg)';
    document.body.append(sample);
    const { backgroundColor, color, borderTopColor } = getComputedStyle(sample);
    sample.remove();
    return { selection: backgroundColor, text: color, activeBorder: borderTopColor };
  });
  await expect(selected.locator('..')).toHaveCSS('background-color', theme.selection);
  await expect(selected).toHaveCSS('color', theme.text);
  await expect(selected.locator('..')).toHaveCSS('box-shadow', 'none');
  await selected.focus();
  const idleBorder = await body.evaluate((el) => getComputedStyle(el).borderTopColor);
  expect(idleBorder).not.toBe(theme.activeBorder);
  await body.click();
  await expect(body).toHaveCSS('border-top-color', theme.activeBorder);
  await selected.focus();
  await expect(body).toHaveCSS('border-top-color', idleBorder);
  const toolbar = page.locator('.mini-app-widget header');
  const colors = await toolbar
    .locator('button,a')
    .evaluateAll((items) => items.map((item) => getComputedStyle(item).color));
  expect(colors).toHaveLength(2);
  expect(new Set(colors).size).toBe(1);
  const grip = toolbar.getByRole('group', { name: '调整小窗大小' });
  const width = async () =>
    Math.round((await page.locator('.mini-app-widget').boundingBox())!.width);
  const initialWidth = await width();
  await grip.press('ArrowRight');
  await expect.poll(width).toBe(initialWidth + 16);
  const widget = page.locator('.mini-app-widget');
  const closeBox = (await widget.getByRole('button', { name: '关闭' }).boundingBox())!;
  expect(closeBox.x + closeBox.width).toBeLessThanOrEqual(
    (await widget.locator('.resize-top').boundingBox())!.x
  );
  for (const [corner, dy] of [
    ['bottom', 36],
    ['top', 24]
  ] as const) {
    const before = (await widget.boundingBox())!;
    const zone = widget.locator('.resize-' + corner);
    await expect(zone).toHaveCSS('cursor', corner === 'top' ? 'nesw-resize' : 'nwse-resize');
    expect(await zone.evaluate((el) => getComputedStyle(el, '::after').content)).toBe('none');
    const handle = (await zone.boundingBox())!;
    const x = handle.x + handle.width / 2,
      y = handle.y + handle.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 20, y + dy, { steps: 4 });
    await page.mouse.up();
    await expect.poll(width).toBe(before.width + 20);
    await expect
      .poll(async () => Math.round((await widget.boundingBox())!.height - before.height))
      .toBe(corner === 'top' ? -dy : dy);
    await expect
      .poll(async () => Math.round((await widget.boundingBox())!.y - before.y))
      .toBe(corner === 'top' ? dy : 0);
  }
  await body.fill('saved across close');
  await page.locator('.mini-app-widget').getByRole('button', { name: '关闭' }).click();
  await expect(page.locator('.mini-app-widget iframe')).toHaveCount(0);
  await expect(page.locator('body')).toHaveAttribute('data-widget-motion', 'exit');
  await openNotebook();
  await expect(body).toHaveValue('saved across close');
  await expect(body).toBeFocused();
  expect(await widgetEntry()).toBe(firstEntry);
  await expect(widget.getByRole('progressbar')).toHaveCount(0);
  // A fresh page discards the warm document. Exercise both cold admission paths.
  await page.reload();
  await expect(notes).toBeVisible();
  const cancelled = Promise.withResolvers<void>();
  await page.route(
    '**/api/experimental/apps/*/runtime',
    async (route) => {
      await cancelled.promise;
      await route.abort();
    },
    { times: 1 }
  );
  try {
    await openNotebook();
    await expect(widget.getByRole('progressbar')).toBeVisible();
    await widget.getByRole('button', { name: '关闭' }).click();
    await expect(page.locator('.mini-app-launcher')).toHaveCount(0);
    await expect(widget).toHaveCount(0);
  } finally {
    cancelled.resolve();
  }
  const gate = Promise.withResolvers<void>();
  await page.route(
    '**/api/experimental/apps/*/runtime',
    async (route) => {
      await gate.promise;
      await route.continue();
    },
    { times: 1 }
  );
  try {
    await openNotebook();
    await expect(widget.getByRole('progressbar')).toBeVisible();
    const ring = widget.getByRole('progressbar').locator('.mar-busy-indicator');
    await expect(ring).toBeVisible();
    expect(
      await ring.evaluate((el) =>
        el
          .getAnimations()
          .some((a) => a.playState === 'running' && a.effect?.getTiming().iterations === Infinity)
      )
    ).toBe(true);
    expect(await width()).toBe(initialWidth + 56);
  } finally {
    gate.resolve();
  }
  await expect.poll(width).toBe(initialWidth + 56);
  await expect(body).toHaveValue('saved across close');
  expect(await widgetEntry()).toBe(firstEntry);
  await expect(widget.getByRole('progressbar')).toHaveCount(0);
  await expect(notebookFrame.locator('footer span')).toHaveText('18/4000');
  await expect(notebookFrame.locator('output')).toHaveText('已同步');

  await expect(page.getByText('本次运行已结束，请从工作台重新打开。')).toHaveCount(0);
  await expect(page.getByText(/未确认小窗/)).toHaveCount(0);
  await notebookFrame.locator('#add').click();
  const source = dialog.getByText('便签', { exact: true });
  await expect(source).toBeVisible();
  await expect(source.locator('svg')).toHaveCount(0);
  await dialog.getByRole('textbox').fill('second');
  await dialog.getByRole('button', { name: '确定', exact: true }).click();
  await expect(selected).toHaveText('second');
  await expect(selected.locator('..')).toHaveCSS('background-color', theme.selection);
  await expect(selected).toHaveCSS('color', theme.text);
  const scratchTab = notebookFrame.getByRole('tab', { name: '速记' });
  await expect(scratchTab.locator('..')).not.toHaveCSS('background-color', theme.selection);
  await body.fill('first draft');
  await expect(body).toHaveCSS('border-top-color', theme.activeBorder);
  await expect(notebookFrame.locator('output')).toHaveText('已同步');
  const more = notebookFrame.getByRole('button', { name: '更多操作' });
  const refresh = notebookFrame.locator('#refresh');
  await expect(refresh).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await refresh.hover();
  await expect(refresh).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const tabBox = (await selected.boundingBox())!;
  const selectedSurface = (await selected.locator('..').boundingBox())!;
  expect(selectedSurface.height).toBe(24);
  expect(tabBox.height).toBeGreaterThanOrEqual(24);
  const toolbarBox = (await notebookFrame.locator('header').boundingBox())!;
  expect(toolbarBox.height).toBe(29);
  let previousRight: number | undefined;
  for (const control of [more, notebookFrame.locator('#add'), refresh]) {
    const box = (await control.boundingBox())!;
    expect(box.width).toBe(box.height);
    expect(box.width).toBeGreaterThanOrEqual(24);
    expect(box.y + box.height / 2).toBeCloseTo(tabBox.y + tabBox.height / 2, 0);
    expect(toolbarBox.y + toolbarBox.height - 1 - box.y - box.height).toBeGreaterThanOrEqual(4);
    if (previousRight !== undefined) expect(box.x - previousRight).toBeCloseTo(4, 0);
    previousRight = box.x + box.width;
  }
  await more.press('ArrowDown');
  await expect(notebookFrame.locator('#rename')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();
  await expect(notebookFrame.getByRole('menu')).toBeHidden();
  await more.click();
  await notebookFrame.getByRole('menuitem', { name: '重命名' }).click();
  await dialog.getByRole('textbox', { name: '重命名' }).fill('renamed');
  await dialog.getByRole('button', { name: '确定', exact: true }).click();
  await expect(notebookFrame.getByRole('tab', { selected: true })).toHaveText('renamed');
  await notebookFrame.locator('#add').click();
  await dialog.getByRole('textbox').fill('third');
  await dialog.getByRole('button', { name: '确定', exact: true }).click();
  await expect(notebookFrame.getByRole('tab', { selected: true })).toHaveText('third');
  await more.click();
  await notebookFrame.locator('#left').click();
  await expect(notebookFrame.getByRole('tab')).toHaveText(['速记', 'third', 'renamed']);
  await notebookFrame.getByRole('tab').last().click();
  await expect(body).toHaveValue('first draft');
  const phone = await page.context().newPage();
  try {
    await phone.setViewportSize({ width: 390, height: 844 });
    const releaseSdk = Promise.withResolvers<void>();
    const sdkScript = (url: URL) => url.pathname === '/mini-app-sdk.js';
    await phone.route(sdkScript, async (route) => {
      await releaseSdk.promise;
      await route.continue();
    });
    const waiting = phone.waitForRequest((req) => sdkScript(new URL(req.url())));
    try {
      await phone.goto((await page.locator('.mini-app-widget a').getAttribute('href'))!, {
        waitUntil: 'domcontentloaded'
      });
      await waiting;
      await expect(phone.locator('iframe')).toHaveCSS('visibility', 'hidden');
      await expect(phone.locator('html')).toHaveCSS('color-scheme', 'dark');
    } finally {
      releaseSdk.resolve();
    }
    await expect(phone.locator('iframe')).toBeVisible();
    const mobile = phone.frameLocator('iframe');
    await expect(mobile.locator('#body')).toBeFocused();
    await mobile.getByRole('tab', { name: 'renamed' }).click();
    await expect(phone.locator('.mini-app-page iframe')).toHaveCSS('height', '844px');
    await expect(phone.locator('.mini-app-page iframe')).toHaveCSS('width', '390px');
    await expect(mobile.locator('#body')).toHaveValue('first draft');
    await mobile.locator('#more').click();
    await mobile.locator('#rename').click();
    const sheet = mobile.getByRole('dialog');
    await sheet.getByRole('textbox').fill('cancelled by back');
    await phone.evaluate(() => window.history.back());
    await expect(sheet).not.toBeVisible();
    await expect(mobile.getByRole('tab', { selected: true })).toHaveText('renamed');
    await widget.getByRole('button', { name: '关闭' }).click();
    await expect(widget).toHaveCount(0);
    await mobile.locator('#body').fill('from mobile');
    await expect(mobile.locator('output')).toHaveText('已同步');
    await openNotebook();
    await expect(selected).toHaveText('renamed');
    await expect(body).toHaveValue('from mobile');
  } finally {
    await phone.close();
  }
  await more.click();
  await notebookFrame.locator('#remove').click();
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(body).toHaveValue('saved across close');
  await expect(notebookFrame.locator('footer span')).toHaveText('18/4000');
  await expect.poll(width).toBe(initialWidth + 56);
  // The scratchpad and one ordinary note remain. Fill the other slots via the public SDK.
  await body.evaluate(async () => {
    const store = (window as MiniAppFrame).mar.app.store;
    for (let i = 0; i < 23; i++) {
      const key = 'notes/' + crypto.randomUUID();
      await store.set(
        key,
        { title: 'Note ' + i, body: '' },
        { ifRevision: (await store.get(key)).revision }
      );
    }
  });
  await expect(notebookFrame.getByRole('tab')).toHaveCount(25);
  await notebookFrame.locator('#add').click();
  await expect(dialog.getByText('便签已满，请先释放空间。')).toBeVisible();
  await expect(dialog.getByRole('textbox')).toHaveCount(0);
});

async function withPinnedWidgets(
  page: import('@playwright/test').Page,
  owner: { origin: string; headers: () => Promise<Record<string, string>> },
  names: string[],
  run: () => Promise<void>
) {
  const api = '/api/experimental/apps';
  const headers = await owner.headers();
  const ids: string[] = [];
  try {
    for (const [pinOrder, name] of names.entries()) {
      const saved = await page.request.post(api + '?creationId=' + randomUUID(), {
        headers: { ...headers, 'content-type': 'application/zip' },
        data: zip([
          ['index.html', name],
          [
            'app.json',
            JSON.stringify({ name, app: { entry: 'index.html' }, widget: { entry: 'index.html' } })
          ]
        ])
      });
      expect(saved.ok()).toBe(true);
      const { appId, draftSnapshotId } = await saved.json();
      ids.push(appId);
      expect(
        (
          await page.request.post(api + '/' + appId + '/publish', {
            headers,
            data: { snapshotId: draftSnapshotId, expectedPublishedSnapshotId: null }
          })
        ).ok()
      ).toBe(true);
      expect(
        (
          await page.request.patch(api + '/' + appId + '/preferences', {
            headers,
            data: { pinOrder }
          })
        ).ok()
      ).toBe(true);
    }
    await page.goto(owner.origin + '/console');
    await run();
  } finally {
    // Loading the console refreshes the session's CSRF token.
    const cleanupHeaders = await owner.headers();
    for (const id of ids) {
      const response = await page.request.delete(api + '/' + id, { headers: cleanupHeaders });
      expect(response.status()).toBe(204);
    }
  }
}

test('Widget LRU preserves three documents and evicts only the least recently used one', async ({
  page,
  owner
}) => {
  const names = ['Calendar', 'Weather', 'Tasks', 'Travel'];
  await withPinnedWidgets(page, owner, names, async () => {
    const pins = page.locator('.activity-rail .mini-app-pin');
    const body = page.frameLocator('.mini-app-widget iframe').locator('body');
    const admissions: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && /\/apps\/[^/]+\/runtime$/.test(request.url()))
        admissions.push(request.url());
    });
    const show = async (i: number, warm = false) => {
      await pins.nth(i).click();
      await expect(body).toHaveText(names[i]! + (warm ? ' draft' : ''));
      await expect(body).toBeVisible();
      if (!warm) await body.evaluate((el) => el.append(' draft'));
    };
    await show(0);
    const first = await body.elementHandle();
    await first.evaluate(() => {
      location.hash = '/draft';
    });
    await show(1);
    expect(
      await first.evaluate(async () => {
        try {
          await (window as MiniAppFrame).mar.app.ui.confirm({
            title: 'Hidden',
            message: 'Hidden widget'
          });
          return 'unexpected';
        } catch (error) {
          return (error as { code: string }).code;
        }
      })
    ).toBe('UI_UNAVAILABLE');
    await show(2);
    await show(0, true);
    expect(await first.evaluate((el) => el.isConnected)).toBe(true);
    expect(await first.evaluate(() => location.hash)).toBe('#/draft');
    const released = page.waitForResponse(
      (response) =>
        response.request().method() === 'DELETE' &&
        response.url().includes('/api/experimental/app-runtime/')
    );
    // Move focus while the evicted frame is still acknowledging its close.
    await pins.first().evaluate((pin) => {
      const observer = new MutationObserver(() => {
        if (!document.querySelector('.mini-app-document iframe[hidden]')) return;
        observer.disconnect();
        (pin as HTMLElement).focus();
      });
      observer.observe(document.body, {
        attributes: true,
        subtree: true,
        attributeFilter: ['hidden']
      });
    });
    await show(3);
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    );
    await expect(pins.first()).toBeFocused();
    expect((await released).ok()).toBe(true);
    await expect(page.getByText(/未确认小窗/)).toHaveCount(0);
    await expect(page.locator('.mini-app-document iframe')).toHaveCount(3);
    await show(2, true);
    await show(0, true);
    expect(admissions).toHaveLength(4);
    await show(1);
    expect(admissions).toHaveLength(5);
    await expect(page.locator('.mini-app-document iframe')).toHaveCount(3);
    // A document navigation drops the original SDK port, unlike a hash change.
    await body.evaluate(() => location.replace('about:blank'));
    await expect(body).toHaveText('');
    await pins.nth(1).click();
    await expect(page.locator('.mini-app-widget')).toHaveCount(0);
    expect(admissions).toHaveLength(5);
    await pins.nth(1).click();
    await expect(body).toHaveText('Weather');
    expect(admissions).toHaveLength(6);
    // The preference fixture rotates CSRF, so check admission counts before it.
    await body.evaluate((el) => el.append(' draft'));
    const preferences = new URL(admissions[0]!);
    preferences.pathname = preferences.pathname.replace(/runtime$/, 'preferences');
    const disabled = await page.request.patch(preferences.href, {
      headers: await owner.headers(),
      data: { enabled: false }
    });
    expect(disabled.ok()).toBe(true);
    await expect(pins).toHaveCount(3);
    await expect(page.locator('.mini-app-document iframe')).toHaveCount(2);
    await expect(body).toHaveText('Weather draft');
  });
});

test('Switching pinned widgets preserves the exiting size and mounts a fresh document', async ({
  page,
  owner
}) => {
  await withPinnedWidgets(page, owner, ['Calendar', 'Weather'], async () => {
    const pins = page.locator('.activity-rail .mini-app-pin');
    await expect(pins).toHaveCount(2);
    const pin = pins.first();
    await pin.click();
    const desktopWidget = page.locator('.mini-app-widget');
    const desktopBody = page.frameLocator('.mini-app-widget iframe').locator('body');
    await expect(desktopBody).toHaveText('Calendar');
    await expect(desktopBody).toBeVisible();
    const originalWidth = (await desktopWidget.boundingBox())!.width;
    await desktopWidget.getByRole('group', { name: '调整小窗大小' }).press('ArrowRight');
    await expect(desktopWidget).toHaveCSS('width', `${originalWidth + 16}px`);
    const exitWidth = await pins.nth(1).evaluate(async (next) => {
      const old = document.querySelector('.mini-app-widget')!;
      await Promise.allSettled(
        old
          .closest('[popover]')!
          .getAnimations()
          .map((a) => a.finished)
      );
      next.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      (next as HTMLElement).click();
      await Promise.resolve();
      return old.getBoundingClientRect().width;
    });
    expect(exitWidth).toBe(originalWidth + 16);
    await expect(desktopWidget.locator('strong')).toHaveText('Weather');
    await expect(desktopBody).toHaveText('Weather');
    await expect(desktopWidget).toHaveCSS('width', `${originalWidth}px`);
    const handle = (await desktopWidget.locator('.resize-bottom').boundingBox())!;
    const x = handle.x + handle.width / 2,
      y = handle.y + handle.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 20, y, { steps: 4 });
    await page.mouse.up();
    await expect(desktopWidget).toHaveCSS('width', `${originalWidth + 20}px`);
    await desktopWidget.getByRole('button', { name: '关闭' }).click();
    await expect(desktopWidget).toHaveCount(0);
  });
});

test('Only the first five pins appear on desktop; mobile fits pins and reorders the full list', async ({
  page,
  owner,
  browserName
}) => {
  const names = ['Calendar', 'Weather', 'Tasks', 'Reading', 'Music', 'Travel'];
  await withPinnedWidgets(page, owner, names, async () => {
    const rail = page.locator('.activity-rail');
    const pins = rail.locator('.mini-app-pin');
    const trigger = rail.getByRole('button', { name: 'MAR 应用', exact: true });
    await expect(pins).toHaveCount(5);
    await expect(pins.last()).toHaveAccessibleName('Music');
    const pin = pins.first();
    expect(await pin.getAttribute('title')).toBeNull();
    await pin.hover();
    const tip = page.getByRole('tooltip').filter({ hasText: names[0]! });
    await expect(tip).toBeVisible();
    expect((await tip.boundingBox())!.x).toBeGreaterThan((await pin.boundingBox())!.x);
    await page.mouse.move(1, 1);
    await expect(tip).toBeHidden();
    const bounds = await trigger.boundingBox();
    expect(await pins.first().boundingBox()).toMatchObject({
      width: bounds!.width,
      height: bounds!.height,
      x: bounds!.x
    });
    expect((await pins.first().boundingBox())!.y).toBeGreaterThan((await trigger.boundingBox())!.y);
    await trigger.click();
    const grid = page.locator('.mini-app-grid');
    const marked = grid.locator('.mini-app-tile:has(.pin-mark)');
    await expect(marked.locator('small')).toHaveText(names);
    const more = marked.first().getByRole('button');
    await expect(more).toHaveCount(0);
    const tile = marked.first().getByRole('link');
    const tileBackground = await tile.evaluate((el) => getComputedStyle(el).backgroundColor);
    await tile.hover();
    await expect(tile).not.toHaveCSS('background-color', tileBackground);
    await tile.click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: '取消固定' })).toBeVisible();
    await expect(more).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(marked.first().getByRole('link')).toBeVisible();
    const edit = page.locator('.mini-app-launcher').getByRole('button', { name: '编辑' });
    const filter = page.locator('.mini-app-launcher .mar-quick-filter');
    const height = (await filter.boundingBox())!.height;
    expect((await edit.boundingBox())!.height).toBe(height);
    await edit.press('Enter');
    const done = page.locator('.mini-app-launcher').getByRole('button', { name: '完成' });
    expect((await done.boundingBox())!.height).toBe(height);
    await expect(marked.getByRole('button')).toHaveCount(names.length);
    await expect(grid.getByRole('button')).toHaveCount(
      await grid.locator('.mini-app-tile').count()
    );
    await expect(grid.getByRole('link')).toHaveCount(0);
    const idle = await more.evaluate((el) => {
      const style = getComputedStyle(el);
      return { background: style.backgroundColor, color: style.color };
    });
    await more.hover();
    await expect(more).not.toHaveCSS('background-color', idle.background);
    await expect(more).not.toHaveCSS('color', idle.color);
    await expect(marked.first().locator('a')).toHaveCSS('background-color', tileBackground);
    await page.mouse.move(1, 1);
    await expect(more).toHaveCSS('background-color', idle.background);
    await expect(more).toHaveCSS('color', idle.color);
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 390, height: 844 });
    const overflow = rail.getByRole('button', { name: '更多固定应用' });
    await expect(overflow).toBeInViewport({ ratio: 1 });
    await expect(pins.first()).toHaveAccessibleName('Calendar');
    const count = await pins.count();
    expect(count).toBeLessThan(names.length);
    expect((await pins.first().boundingBox())!.x).toBeGreaterThan((await trigger.boundingBox())!.x);
    expect((await overflow.boundingBox())!.x).toBeGreaterThan((await pins.last().boundingBox())!.x);
    await page.setViewportSize({ width: 640, height: 390 });
    await expect(pins).toHaveCount(names.length);
    await expect(overflow).toHaveCount(0);
    await pins.last().click();
    const content = page.frameLocator('.mini-app-widget iframe').locator('body');
    await expect(content).toHaveText('Travel');
    await content.evaluate((body) => body.append(' draft'));
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(overflow).toBeInViewport({ ratio: 1 });
    expect(await pins.count()).toBeLessThan(count);
    await expect(content).toBeVisible();
    await expect(content).toHaveText('Travel draft');
    await page.locator('.mini-app-widget').getByRole('button', { name: '关闭' }).press('Escape');
    await expect(trigger).toBeFocused();
    await expect(page.locator('.mini-app-widget iframe')).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(pins).toHaveCount(count);
    await overflow.click();
    await expect(grid).toBeVisible();
    await overflow.click();
    await expect(grid).toBeHidden();
    await overflow.press('Enter');
    await edit.focus();
    await page.keyboard.press('Escape');
    await expect(overflow).toBeFocused();
    await overflow.click();
    await expect(marked.locator('small')).toHaveText(names);
    await expect(more).toHaveCount(0);
    await edit.click();
    await more.click();
    await expect(page.getByRole('menuitem', { name: '取消固定' })).toBeVisible();
    await page.keyboard.press('Escape');
    const handle = marked.last().locator('.pin-mark');
    const target = marked.first();
    if (browserName === 'chromium') {
      const client = await page.context().newCDPSession(page);
      try {
        const from = (await handle.boundingBox())!,
          to = (await target.boundingBox())!;
        const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
        const end = { x: to.x + to.width / 2, y: to.y + to.height / 2 };
        await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
        await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [end] });
        await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } finally {
        await client.detach();
      }
    } else await marked.last().locator('a').dragTo(target.locator('a'));
    await expect(marked.first()).toContainText('Travel');
    await expect(pins.first()).toHaveAccessibleName('Travel');
    await page.keyboard.press('Escape');
    await expect(grid).toBeHidden();
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(pins).toHaveCount(5);
    await expect(pins.first()).toHaveAccessibleName('Travel');
    await expect(pins.last()).toHaveAccessibleName('Reading');
  });
});

test('Chat preview navigates a fresh browser page directly for each surface without exposing ticket data', async ({
  owner,
  page,
  browser
}) => {
  const root = '/api/experimental/apps';
  const headers = await owner.headers();
  const widgetSize = { width: 480, height: 300 };
  const saved = await page.request.post(root + '?creationId=' + randomUUID(), {
    headers: { ...headers, 'content-type': 'application/zip' },
    data: zip([
      ['index.html', 'Standalone preview'],
      ['widget.html', 'Widget preview'],
      [
        'app.json',
        JSON.stringify({
          app: { entry: 'index.html' },
          widget: { entry: 'widget.html', ...widgetSize }
        })
      ]
    ])
  });
  expect(saved.ok()).toBe(true);
  const { appId, draftSnapshotId: snapshotId } = await saved.json();
  // Substitute only Node transport. Exercise the real CLI and one-use Playwright helper.
  const lease = await acquireSandboxMarapp(tmpdir(), async (command) => {
    if (command.action !== 'preview') throw Error();
    const ticket = await page.request.post(root + '/' + command.appId + '/preview', {
      headers,
      data: { snapshotId: command.snapshotId, surface: command.surface }
    });
    const metadata = await ticket.json();
    metadata.url = owner.origin + metadata.url;
    return { metadata };
  });
  const directory = lease.profile.mount.source;
  const socket = join(directory, 'relay.sock');
  const { openPreview } = createRequire(import.meta.url)(join(directory, 'preview.cjs'));
  const previous = process.env['MARAPP_SOCKET'];
  process.env['MARAPP_SOCKET'] = socket;
  try {
    for (const surface of ['standalone', 'widget'] as const) {
      const { stdout, stderr } = await promisify(execFile)(lease.profile.command.source, [
        'preview',
        appId,
        '--snapshot',
        snapshotId,
        '--surface',
        surface
      ]);
      expect((stdout + stderr).includes('#preview=')).toBe(false);
      const { previewId } = JSON.parse(stdout);
      const temp = await browser.newPage();
      try {
        await openPreview(temp, previewId);
        await expect(openPreview(temp, previewId)).rejects.toThrow('Preview unavailable');
        const body = temp.frameLocator('iframe').locator('body');
        await expect(body).toHaveText(
          surface === 'widget' ? 'Widget preview' : 'Standalone preview'
        );
        expect(
          await body.evaluate(() => (window as MiniAppFrame).mar.app.context.get())
        ).toMatchObject({
          mode: 'preview',
          surface
        });
        if (surface === 'widget') {
          const widget = temp.locator('.mini-app-document');
          const box = (await widget.boundingBox())!;
          const viewport = temp.viewportSize()!;
          expect(box).toMatchObject(widgetSize);
          expect(box.x * 2 + box.width).toBeCloseTo(viewport.width, 0);
          expect(box.y * 2 + box.height).toBeCloseTo(viewport.height, 0);
          const small = { width: 390, height: 240 };
          await temp.setViewportSize(small);
          expect(await widget.boundingBox()).toEqual({ x: 0, y: 0, ...small });
          await temp.setViewportSize(viewport);
          expect(await widget.boundingBox()).toEqual(box);
        }
        expect(new URL(temp.url()).hash).toBe('');
      } finally {
        await temp.close();
      }
    }
  } finally {
    if (previous === undefined) delete process.env['MARAPP_SOCKET'];
    else process.env['MARAPP_SOCKET'] = previous;
    await lease.close();
    await page.request.delete(root + '/' + appId, { headers });
  }
});

test('Mini App management separates grants from publishing and protects drafts', async ({
  page,
  owner
}) => {
  const root = '/api/experimental/apps';
  const draft = {
    app: { entry: 'index.html' },
    name: '项目周报',
    version: '1.2.0',
    description: '汇总本周进度与待办事项，标记负责人和截止时间。'.repeat(3)
  };
  const apps = [
    {
      appId: randomUUID(),
      draft,
      published: { ...draft, version: '1.1.0' },
      organizationId: 1,
      canManage: true,
      canShare: true,
      enabled: true,
      personalEnabled: null,
      pinOrder: null,
      draftSnapshotId: 'current',
      publishedSnapshotId: 'prior',
      activeShares: 2
    }
  ];
  let team = '产品组';
  let publications = 0;
  await page.route('**' + root, (route) => route.fulfill({ json: { items: apps } }));
  await page.route('**' + root + '/organizations', (route) =>
    route.fulfill({
      json: {
        managed: [8, 1],
        member: 8,
        directory: [
          { id: 8, name: '研发中心', parentOrganizationId: null },
          { id: 1, name: team, parentOrganizationId: 8 }
        ]
      }
    })
  );
  await page.route('**' + root + '/*/publish', (route) => {
    expect(route.request().postDataJSON()).toEqual({
      snapshotId: 'current',
      expectedPublishedSnapshotId: 'prior'
    });
    publications++;
    return route.fulfill({ json: {} });
  });
  await page.goto(owner.origin + '/console?view=management&management=mini-apps');
  const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
  await expect(manager.getByRole('tab')).toHaveCount(0);
  await manager.getByRole('radio', { name: '组织应用' }).check();
  await expect(manager.getByRole('button', { name: '我的应用', exact: true })).toBeVisible();
  const row = manager
    .getByRole('row')
    .or(manager.getByRole('listitem'))
    .filter({ hasText: '项目周报' });
  await page.route('**/api/resource-grants?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get('resourceType')).toBe('MINI_APP');
    expect(query.get('miniAppId')).toBe(apps[0]!.appId);
    return route.fulfill({ json: { grants: [] } });
  });
  await row.getByRole('button', { name: '授权', exact: true }).click();
  const grants = page.getByRole('dialog', { name: '应用授权' });
  await expect(grants.getByText(/所有下级组织/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(grants).not.toBeVisible();
  const dialog = page.getByRole('dialog', { name: '发布新版' });
  const details = page.getByRole('dialog', { name: '应用详情' });
  await expect(row.getByRole('button', { name: '授权', exact: true })).toBeVisible();
  await expect(row.locator('[data-mar-icon="mini-apps"]')).toBeVisible();
  await expect(manager.getByText('版本', { exact: true })).toBeVisible();
  await expect(row.getByText('1.1.0', { exact: true })).toBeVisible();
  await expect(row.getByText('草稿 1.2.0', { exact: true })).toBeVisible();
  const layout = async () => ({
    search: (await manager.locator('.mar-filter-field').first().boundingBox())!.width,
    height: (await row.boundingBox())!.height,
    title: await row.getByText('项目周报', { exact: true }).evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const { x, y } = range.getBoundingClientRect();
      return { x, y };
    })
  });
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 1920, height: 1000 });
  await expect(row.getByText(draft.description)).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const managedLayout = await layout();
  await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  await expect(row.getByRole('button', { name: draft.name })).toBeVisible();
  expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await row.getByText(draft.description).hover();
  await expect(page.getByRole('tooltip').filter({ hasText: draft.description })).toBeVisible();
  await page.locator('.activity-rail').getByRole('button', { name: '管理', exact: true }).click();
  await manager.getByRole('radio', { name: '组织应用' }).check();
  await expect(row).toBeVisible();
  expect(await layout()).toEqual(managedLayout);
  await page.setViewportSize(viewport);
  const refresh = manager.getByRole('button', { name: '刷新', exact: true });
  await expect(refresh).toHaveText('刷新');
  const filterBox = await manager.locator('.mar-resource-filters').boundingBox();
  expect((await refresh.boundingBox())!.y).toBeGreaterThanOrEqual(filterBox!.y + filterBox!.height);
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await expect(row.getByRole('button', { name: '发布', exact: true })).toHaveCount(0);
  await row.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(page.getByText(/分享链接永久失效/)).toBeVisible();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await row.getByRole('button', { name: '项目周报', exact: true }).click();
  await expect(details).toContainText('发布版本1.1.0');
  await expect(details).toContainText('草稿版本1.2.0');
  await details.getByRole('button', { name: '发布新版' }).click();
  await expect(dialog.getByText(/研发中心 \/ 产品组/)).toBeVisible();
  await expect(dialog.getByText(/2 个有效分享链接/)).toBeVisible();
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  expect(publications).toBe(0);
  await page.route(
    '**' + root + '/*/publish',
    (route) => route.fulfill({ status: 400, json: { error: 'APP_REQUEST_INVALID' } }),
    { times: 1 }
  );
  await dialog.getByRole('button', { name: '发布新版', exact: true }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(dialog.getByRole('alert')).not.toContainText('ZIP');
  await expect(dialog.getByText(/发布不会更改授权/)).toBeVisible();
  await page.route(
    '**' + root + '/*/publish',
    (route) => route.fulfill({ status: 409, json: { error: { code: 'APP_CONFLICT' } } }),
    { times: 1 }
  );
  await dialog.getByRole('button', { name: '发布新版', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('版本已变化');
  await page.keyboard.press('Escape');
  await details.getByRole('button', { name: '发布新版' }).click();
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  await dialog.getByRole('button', { name: '发布新版', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  expect(publications).toBe(1);
  await details.getByText('关闭', { exact: true }).click();
  const remove = row.getByRole('button', { name: '删除', exact: true });
  await remove.click();
  await expect(details).not.toBeVisible();
  await expect(page.getByText(/项目周报.*所有成员数据/)).toBeVisible();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(remove).toBeFocused();
  await row.getByText('研发中心 / 产品组', { exact: true }).click();
  await expect(details.getByText(apps[0]!.appId)).toBeVisible();
  await expect(details.getByText('研发中心 / 产品组')).toBeVisible();
  await expect(details.getByRole('button', { name: /删除/ })).toHaveCount(0);
  await expect(details.getByRole('button', { name: '配置', exact: true })).toHaveCSS(
    'border-top-style',
    'solid'
  );
  const checkFooter = async (actionHeight: number) => {
    const footer = details.locator('footer');
    const close = footer.getByRole('button', { name: '关闭', exact: true });
    await expect(close).toBeInViewport({ ratio: 1 });
    const bounds = (await footer.boundingBox())!;
    const end = (await close.boundingBox())!;
    expect(end.height).toBeGreaterThanOrEqual(32);
    expect(end.x + end.width).toBeCloseTo(bounds.x + bounds.width, 0);
    const actions = footer.locator('.detail-actions').getByRole('button');
    await expect(actions.first()).toHaveAccessibleName('配置');
    let previous: typeof bounds | undefined;
    for (const button of await actions.all()) {
      await expect(button).toBeInViewport({ ratio: 1 });
      const box = (await button.boundingBox())!;
      expect(box.height).toBe(actionHeight);
      expect(box.y + box.height).toBeLessThan(end.y);
      if (previous && box.y === previous.y) {
        expect(box.x - previous.x - previous.width).toBeCloseTo(8, 0);
      } else {
        expect(box.x).toBeCloseTo(bounds.x, 0);
        if (previous) expect(box.y - previous.y - previous.height).toBeCloseTo(8, 0);
      }
      previous = box;
    }
    expect(await footer.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  };
  await checkFooter(26);
  await details.getByRole('button', { name: '丢弃草稿' }).click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(details.getByText('草稿有更改')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(details).not.toBeVisible();
  await expect(row.getByText('草稿有更改')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const scrollTable = async () => {
    await expect
      .poll(() =>
        row.evaluate((el) => {
          for (let box = el.parentElement; box; box = box.parentElement) {
            if (
              box.scrollWidth > box.clientWidth &&
              ['auto', 'scroll'].includes(getComputedStyle(box).overflowX)
            ) {
              box.scrollLeft = box.scrollWidth;
              return box.scrollLeft > 0 && document.documentElement.scrollWidth <= innerWidth;
            }
          }
          return false;
        })
      )
      .toBe(true);
  };
  await expect(row.getByText('研发中心 / 产品组', { exact: true })).toBeVisible();
  await expect(row.getByRole('button', { name: '授权', exact: true })).toBeVisible();
  await scrollTable();
  await expect(row.getByRole('button', { name: '预览', exact: true })).toBeInViewport({ ratio: 1 });
  await expect(row.getByRole('button', { name: '撤回' })).toBeInViewport({ ratio: 1 });
  await expect(remove).toBeInViewport({ ratio: 1 });
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  let preference: boolean | null = null;
  await page.route('**' + root + '/*/preferences', async (route) => {
    await delayed;
    preference = route.request().postDataJSON().enabled;
    Object.assign(apps[0]!, { personalEnabled: preference, enabled: preference ?? true });
    return route.fulfill({ json: {} });
  });
  await expect(manager.getByRole('switch')).toHaveCount(0);
  await row.getByRole('button', { name: '项目周报' }).click();
  await expect(details.getByRole('button', { name: '发布新版', exact: true })).toBeVisible();
  await checkFooter(32);
  await page.keyboard.press('Escape');
  await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  await expect(row.getByText('研发中心 / 产品组', { exact: true })).toBeVisible();
  team = '产品中心';
  await refresh.click();
  await expect(row.getByText('研发中心 / 产品中心', { exact: true })).toBeVisible();
  const toggle = row.getByRole('switch', { name: '启用：项目周报' });
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeInViewport({ ratio: 1 });
  await expect(row.getByText('1.1.0', { exact: true })).toBeVisible();
  expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  try {
    await toggle.click();
    await expect(toggle).toBeDisabled();
    await expect(details).not.toBeVisible();
    await selectMobileMode(page, '管理');
    await page
      .getByRole('navigation', { name: '管理菜单' })
      .getByRole('button', { name: 'MAR 应用' })
      .click();
    await manager.getByRole('button', { name: '我的应用', exact: true }).click();
    await expect(toggle).toBeDisabled();
  } finally {
    release();
  }
  await expect(toggle).not.toBeChecked();
  await expect(details).not.toBeVisible();
  expect(preference).toBe(false);
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: draft.name }).click();
  await details.getByRole('button', { name: '恢复默认' }).click();
  await expect(toggle).toBeChecked();
  expect(preference).toBeNull();
  await page.keyboard.press('Escape');
  await expect(row).toBeVisible();
});

test('A member revokes a paused link without enabling the app', async ({ page, owner }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const root = '/api/experimental/apps',
    appId = randomUUID(),
    id = randomUUID();
  const published = { app: { entry: 'index.html' }, name: 'Weekly' };
  const app = {
    appId,
    organizationId: 1,
    draft: published,
    published,
    canManage: false,
    canShare: true,
    enabled: false,
    personalEnabled: false,
    pinOrder: null,
    draftSnapshotId: 'live',
    publishedSnapshotId: 'live'
  };
  const writes: string[] = [];
  let revoked = false;
  await page.route('**' + root, (route) => route.fulfill({ json: { items: [app] } }));
  await page.route('**' + root + '/organizations', (route) =>
    route.fulfill({
      json: {
        managed: [],
        member: 1,
        directory: [{ id: 1, name: 'Team', parentOrganizationId: null }]
      }
    })
  );
  await page.route('**' + root + '/' + appId + '/**', (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') writes.push(request.method() + ' ' + path);
    if (request.method() === 'DELETE') {
      revoked = true;
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({
      json: { items: revoked ? [] : [{ id, publicAccess: true, expiresAt: Date.now() + 60000 }] }
    });
  });
  await page.goto(owner.origin + '/console?view=management&management=mini-apps');
  const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
  await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  const links = manager.getByRole('button', { name: '已有链接' });
  await links.click();
  const dialog = page.getByRole('dialog', { name: '分享', exact: true });
  const revoke = dialog.getByRole('button', { name: '撤销' });
  await expect(revoke).toBeEnabled();
  await expect(dialog.getByRole('button', { name: '创建链接' })).toBeDisabled();
  await revoke.click();
  await page.locator('.mar-message-box').getByRole('button', { name: '撤销', exact: true }).click();
  await expect(dialog.getByText('暂无分享链接')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(links).toBeFocused();
  await expect(manager.getByRole('switch')).not.toBeChecked();
  expect(writes).toEqual(['DELETE ' + root + '/' + appId + '/shares/' + id]);
});

test('Mini App settings preserve linked chat labels across paging and scope changes', async ({
  page,
  owner
}) => {
  const root = '/api/experimental/apps';
  const draft = { app: { entry: 'index.html' }, name: 'Reports', chat: true };
  const app = {
    appId: randomUUID(),
    draft,
    published: null,
    organizationId: null,
    canManage: true,
    canShare: true,
    enabled: true,
    draftSnapshotId: 'current',
    publishedSnapshotId: null
  };
  let member = true;
  await page.route('**' + root, (route) => route.fulfill({ json: { items: [app] } }));
  await page.route('**' + root + '/organizations', (route) =>
    route.fulfill({
      json: {
        managed: member ? [1] : [],
        member: member ? 1 : null,
        directory: member ? [{ id: 1, name: 'Team', parentOrganizationId: null }] : []
      }
    })
  );
  await page.goto(owner.origin + '/console?view=management&management=mini-apps');
  const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
  await expect(manager).toBeVisible();
  const row = manager.getByRole('row').filter({ hasText: 'Reports' });
  const scope = manager.getByRole('radio', { name: '组织应用' });
  await scope.check();
  await expect(row).toHaveCount(0);
  member = false;
  await manager.getByRole('button', { name: '刷新' }).click();
  await expect(scope).toHaveCount(0);
  await expect(row).toBeVisible();
  const chat = { nodeId: 'node', conversationId: 'old' };
  let saved: unknown;
  await page.route('**' + root + '/*/settings', (route) => {
    if (route.request().method() === 'PATCH') saved = route.request().postDataJSON().chat;
    return route.fulfill({
      json: { chat, items: [], retained: [], revision: 0, snapshotId: 'current' }
    });
  });
  await page.route('**/api/conversations/node/old', (route) =>
    route.fulfill({ json: { conversation: { nodeId: 'node', id: 'old', title: 'Prior chat' } } })
  );
  let initial = 0,
    continuation = 0;
  await page.route('**/api/conversations?**', (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has('scope')) return route.continue();
    if (params.get('query') === 'Budget')
      return route.fulfill({
        json: {
          items: [{ nodeId: 'node', id: 'budget', title: 'Budget review' }],
          nextCursor: null
        }
      });
    const next = params.get('cursor') === 'more';
    if (next ? ++continuation === 1 : ++initial === 1) return route.abort();
    return route.fulfill({
      json: {
        items: [
          {
            nodeId: 'node',
            id: next ? 'second' : 'first',
            title: next ? 'Second chat' : 'First chat'
          }
        ],
        nextCursor: next ? null : 'more'
      }
    });
  });
  await row.getByRole('button', { name: '配置' }).click();
  const dialog = page.getByRole('dialog', { name: '配置' });
  const field = dialog.getByRole('combobox', { name: '关联对话' });
  await expect(field).toHaveAttribute('placeholder', 'Prior chat');
  await field.click();
  const retry = page.getByRole('option', { name: '加载失败，点击重试' });
  await retry.click();
  await expect(page.getByRole('option', { name: 'First chat' })).toBeVisible();
  await retry.click();
  await expect(page.getByRole('option', { name: 'Second chat' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();
  await field.fill('Budget');
  await page.getByRole('option', { name: 'Budget review' }).click();
  await expect.poll(() => initial).toBeGreaterThan(2);
  await expect(field).toHaveAttribute('placeholder', 'Budget review');
  await dialog.getByRole('button', { name: '保存' }).click();
  await expect(dialog).not.toBeVisible();
  expect(saved).toEqual({ nodeId: 'node', conversationId: 'budget' });
});

test('A browser extension remains available when its standalone app is disabled', async ({
  page,
  owner
}) => {
  const root = '/api/experimental/apps';
  const manifest = {
    name: 'Mixed',
    version: '1.0.0',
    app: { entry: 'index.html' },
    extension: { entry: 'theme.css' }
  };
  const app = {
    appId: randomUUID(),
    draft: manifest,
    published: manifest,
    enabled: false,
    organizationId: null,
    releaseGeneration: 1,
    publishedSnapshotId: randomUUID()
  };
  await page.route('**' + root, (route) => route.fulfill({ json: { items: [app] } }));
  await page.route('**/extensions/**/theme.css', (route) =>
    route.fulfill({ contentType: 'text/css', body: ':root{--mixed-active:yes}' })
  );
  await page.goto(owner.origin + '/console?view=management&management=mini-apps');
  const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
  await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  const row = manager.getByRole('listitem').filter({ hasText: 'Mixed' });
  await expect(row).toBeVisible();
  const account = row.getByRole('switch', { name: '启用：Mixed' });
  const local = row.getByRole('switch', { name: /Mixed 扩展/ });
  await expect(account).not.toBeChecked();
  await local.click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(local).not.toBeChecked();
  await local.click();
  await page.getByRole('button', { name: '启用扩展', exact: true }).click();
  await expect(local).toBeChecked();
  await expect(row.getByText('1.0.0', { exact: true })).toHaveCount(1);
  await expect(account).not.toBeChecked();
  await expect(row).toBeVisible();
  await expect(row.getByRole('link')).toHaveCount(0);
  const details = page.getByRole('dialog', { name: '应用详情' });
  await row.getByText('Mixed', { exact: true }).click();
  await expect(details).toBeVisible();
  await expect(details.getByRole('link')).toHaveCount(0);
  await expect(details.getByRole('switch', { name: /Mixed 扩展/ })).toBeChecked();
  await page.keyboard.press('Escape');
  const style = () =>
    page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--mixed-active')
    );
  await expect.poll(style).toBe('yes');
  const prior = app.publishedSnapshotId;
  await page.route('**' + root + '/*/extension-releases/*', (r) =>
    r.fulfill({
      json: {
        release: { snapshotId: prior, entry: 'theme.css', version: '1.0.0', releaseGeneration: 1 }
      }
    })
  );
  app.publishedSnapshotId = randomUUID();
  app.releaseGeneration = 2;
  app.published = { ...manifest, version: '1.1.0' };
  app.enabled = true;
  await manager.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(row).toContainText('应用 1.1.0 · 当前扩展 1.0.0');
  await expect(row.getByRole('button', { name: '更新 1.1.0' })).toBeVisible();
  await row.getByRole('button', { name: 'Mixed' }).press('Enter');
  await expect(details.getByRole('link', { name: '独立打开' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(account).toBeChecked();
  await local.click();
  await expect.poll(style).toBe('');
  await expect(details).not.toBeVisible();
  await expect(account).toBeChecked();
  await expect(local).not.toBeChecked();
});

test('Manual extension updates keep the approved release through refresh and failed activation', async ({
  page,
  owner
}) => {
  const api = '/api/experimental/apps';

  const upload = async (path: string, version: string, fail = false) => {
    const response = await page.request.post(api + path, {
      headers: { ...(await owner.headers()), 'content-type': 'application/zip' },
      data: zip([
        [
          'app.json',
          JSON.stringify({
            name: '工作台时钟',
            version,
            description: '在工作台中显示本地时间。',
            extension: { entry: 'clock.js' }
          })
        ],
        [
          'clock.js',
          fail
            ? 'export default function(){throw Error("failed")}'
            : `export default function({store}){window.clockStore=store;document.body.dataset.clock='${version}';return ()=>delete document.body.dataset.clock}`
        ]
      ])
    });
    expect(response.ok(), String(response.status())).toBe(true);
    return response.json();
  };
  const first = await upload('?creationId=' + randomUUID(), '1.0.0');
  const base = api + '/' + first.appId;
  const publish = async (
    snapshotId: string,
    expectedPublishedSnapshotId: string | null,
    action = 'publish'
  ) => {
    const res = await page.request.post(base + '/' + action, {
      headers: await owner.headers(),
      data: { snapshotId, expectedPublishedSnapshotId }
    });
    expect(res.ok(), String(res.status())).toBe(true);
  };
  await publish(first.draftSnapshotId, null);
  await page.setViewportSize({ width: 1280, height: 820 });
  const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
  const open = async () => {
    await page.goto('/console?view=management&management=mini-apps');
    await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  };
  await open();
  const row = manager.getByRole('listitem').filter({ hasText: '工作台时钟' });
  const toggle = row.getByRole('switch');
  await toggle.click();
  await page.getByRole('button', { name: '启用扩展', exact: true }).click();
  const body = page.locator('body');
  await expect(body).toHaveAttribute('data-clock', '1.0.0');
  type ClockWindow = Window & {
    clockStore: MiniAppFrame['mar']['app']['store'];
    clockEvents: string[];
  };
  const exercise = async () => {
    const store = (window as unknown as ClockWindow).clockStore;
    const events: string[] = [];
    (window as unknown as ClockWindow).clockEvents = events;
    store.watch('clock/', (event) => events.push(event.type));
    const key = 'clock/location';
    const before = await store.get(key);
    const saved = await store.set(key, 'Shanghai', { ifRevision: before.revision });
    let conflict = '';
    try {
      await store.set(key, 'London', { ifRevision: before.revision });
    } catch (error) {
      conflict = (error as { code: string }).code;
    }
    const list = await store.list('clock/', { includeValues: true });

    return { conflict, events, first: list.items[0], revision: saved.revision };
  };
  const result = await page.evaluate(exercise);
  expect(result.conflict).toBe('REVISION_CONFLICT');
  expect(result.events).toContain('resync');
  await expect
    .poll(() => page.evaluate(() => (window as unknown as ClockWindow).clockEvents))
    .toContain('change');
  expect(result.first).toMatchObject({ value: 'Shanghai', revision: result.revision });
  const src = await page.evaluate(
    () =>
      performance.getEntriesByType('resource').find((r) => r.name.endsWith('/published/clock.js'))!
        .name
  );
  const save = (id: string, version: string, fail = false) =>
    upload('/' + first.appId + '/snapshots?expectedDraftSnapshotId=' + id, version, fail);
  const dataUrl = src
    .replace('/extensions/', '/extension-data/')
    .replace('/clock.js', '?key=clock%2Flocation');
  const broken = await save(first.draftSnapshotId, '1.0.1', true);
  expect(
    (await page.request.get(src.replace(first.draftSnapshotId, broken.draftSnapshotId))).status()
  ).toBe(403);
  expect(
    (
      await page.request.get(dataUrl.replace(first.draftSnapshotId, broken.draftSnapshotId))
    ).status()
  ).toBe(403);
  await publish(broken.draftSnapshotId, first.draftSnapshotId);
  await open();
  await expect(toggle).toBeChecked();
  await expect(body).toHaveAttribute('data-clock', '1.0.0');
  expect((await page.request.get(src)).ok()).toBe(true);
  expect(await (await page.request.get(dataUrl)).json()).toMatchObject({ value: 'Shanghai' });
  const details = page.getByRole('dialog', { name: '应用详情' });
  const update = details.getByRole('button', { name: '更新扩展' });
  const confirm = page.getByRole('dialog', { name: '更新扩展' });
  const direct = row.getByRole('button', { name: /^更新 1\./ });
  await expect(direct).toHaveText('更新 1.0.1');
  await expect(direct.locator('.mar-ui-tag')).toBeVisible();
  await direct.click();
  await expect(details).not.toBeVisible();
  await confirm.getByRole('button', { name: '更新扩展' }).click();
  await expect(page.getByText(/更新失败，未更改/)).toBeVisible();
  await expect(body).toHaveAttribute('data-clock', '1.0.0');
  const next = await save(broken.draftSnapshotId, '1.1.0');
  await publish(next.draftSnapshotId, broken.draftSnapshotId);
  await open();
  await expect(row).toContainText('1.1.0');
  await expect(direct).toBeVisible();
  await row.getByRole('button', { name: '工作台时钟' }).click();
  await expect(update.locator('[data-mar-icon="upload"]')).toBeVisible();
  await expect(details).toContainText('当前扩展 1.0.0');
  await update.click();
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(body).toHaveAttribute('data-clock', '1.0.0');
  await page.keyboard.press('Escape');
  await direct.click();
  await confirm.getByRole('button', { name: '更新扩展' }).click();
  await expect(direct).toHaveCount(0);
  await row.getByRole('button', { name: '工作台时钟' }).click();
  await expect(details).toContainText('已是最新版本');
  await expect(body).toHaveAttribute('data-clock', '1.1.0');
  await open();
  await expect(body).toHaveAttribute('data-clock', '1.1.0');
  const readAndDelete = await page.evaluate(async () => {
    const store = (window as unknown as ClockWindow).clockStore;
    const key = 'clock/location';
    const saved = await store.get(key);
    await store.delete(key, { ifRevision: saved.revision });
    return [saved.value, (await store.get(key)).exists];
  });
  expect(readAndDelete).toEqual(['Shanghai', false]);
  await toggle.click();
  await expect(body).not.toHaveAttribute('data-clock', '1.1.0');
  expect(
    await page.evaluate(async () => {
      try {
        await (window as unknown as ClockWindow).clockStore.get('clock/location');
        return false;
      } catch {
        return true;
      }
    })
  ).toBe(true);
  await toggle.click();
  await page.getByRole('button', { name: '启用扩展', exact: true }).click();
  await expect(body).toHaveAttribute('data-clock', '1.1.0');
  await publish(next.draftSnapshotId, next.draftSnapshotId, 'unpublish');
  await publish(next.draftSnapshotId, null);
  expect((await page.request.get(src)).status()).toBe(403);
  expect((await page.request.get(dataUrl)).status()).toBe(403);
  await open();
  await expect(toggle).not.toBeChecked();
  await expect(body).not.toHaveAttribute('data-clock', '1.1.0');
  await page.goto('about:blank');
});

test('Official extensions load together in the workbench and are skipped on safe launch', async ({
  page,
  owner,
  browser
}) => {
  const directory = process.env['MAR_TEST_EXTENSION_DIR'];
  test.skip(!directory, 'Provide the two official extension packages');
  const { readFile } = await import('node:fs/promises');
  const auth = await owner.headers();
  const api = '/api/experimental/apps';
  const installed = [];
  for (const name of ['mar-theme', 'mar-bot']) {
    const response = await page.request.post(api + '?creationId=' + randomUUID(), {
      headers: { ...auth, 'content-type': 'application/zip' },
      data: await readFile(join(directory!, name + '.zip'))
    });
    expect(response.status()).toBeLessThan(300);
    const { appId, draftSnapshotId: snapshotId } = await response.json();
    const base = api + '/' + appId;
    expect(
      (
        await page.request.post(base + '/publish', {
          headers: auth,
          data: { snapshotId, expectedPublishedSnapshotId: null }
        })
      ).ok()
    ).toBe(true);
    for (const suffix of ['', 'manifest.webmanifest']) {
      const entry = await page.request.get('/apps/' + appId + '/' + suffix);
      expect(entry.status()).toBe(409);
    }
    installed.push({ base, snapshotId });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/console?view=management&management=mini-apps');
  const manager = page.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
  await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  const other = await page.context().newPage();
  await other.goto(owner.origin + '/console?view=conversations');
  for (const name of ['MAR Theme', 'MAR Bot']) {
    const toggle = manager.getByRole('switch', { name: new RegExp(name) });
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await page.getByRole('button', { name: '启用扩展', exact: true }).click();
    await expect(toggle).toBeChecked();
  }
  await expect(
    manager
      .getByRole('listitem')
      .filter({ hasText: 'MAR Theme' })
      .locator('[data-mar-icon="mini-apps"]')
  ).toBeVisible();
  const customIcon = manager.getByRole('listitem').filter({ hasText: 'MAR Bot' });
  await expect(customIcon.locator('img')).toBeVisible();
  await customIcon.locator('img').dispatchEvent('error');
  await expect(customIcon.locator('[data-mar-icon="mini-apps"]')).toBeVisible();
  await expect(manager.getByRole('button', { name: '启用应用' })).toHaveCount(0);
  await expect(other.locator('[data-mar-bot]')).toHaveCount(1);
  const mobile = await browser.newContext({
    storageState: { cookies: await page.context().cookies(), origins: [] },
    viewport: { width: 390, height: 844 },
    hasTouch: true
  });
  try {
    const tab = await mobile.newPage();
    await tab.goto(owner.origin + '/console?view=management&management=mini-apps');
    const panel = tab.locator('[data-testid=mini-app-management], [data-testid=personal-apps]');
    await panel.getByRole('button', { name: '我的应用', exact: true }).click();

    await expect(panel.getByRole('switch', { name: /MAR (Bot|Theme) 扩展/ })).toHaveCount(2);
    await expect(
      panel.getByRole('switch', { name: /MAR (Bot|Theme) 扩展/ }).first()
    ).not.toBeChecked();
    await expect(
      panel.getByRole('switch', { name: /MAR (Bot|Theme) 扩展/ }).last()
    ).not.toBeChecked();
    await expect(tab.locator('[data-mar-bot]')).toHaveCount(0);
  } finally {
    await mobile.close();
  }
  await other.close();
  await page.goto('/console?view=conversations');
  const shell = page.locator('.console-shell:not(.console-shell--gate)');
  const bot = page.locator('[data-mar-bot]');
  for (const [mode, image] of [
    ['dark', 'night'],
    ['daylight', 'day']
  ] as const) {
    await page.evaluate((theme) => localStorage.setItem('mar.theme', theme), mode);
    const response = page.waitForResponse((r) => r.url().includes('/api/me/usage/overview?'));
    await page.reload();
    await expect(shell).toHaveCSS('background-image', new RegExp(image + '\\.webp'));
    await expect(bot).toHaveCount(1);
    await shell.evaluate(async (el) => {
      const img = new Image();
      img.src = getComputedStyle(el).backgroundImage.slice(5, -2);
      await img.decode();
      await document.fonts.ready;
    });
    await page.screenshot({ path: join(directory!, image + '.png'), animations: 'disabled' });
    await expect(bot.locator('button#pet')).toHaveCount(1);
    await bot.locator('button#pet').click();
    expect((await response).status()).toBe(200);
    await expect(bot.locator('#inbox .stats')).toContainText('24');
    await expect(bot.locator('#inbox .stats span')).toHaveCount(6);
    await expect(bot.locator('#inbox .stats span').nth(3)).toContainText('7');
    await page.screenshot({
      path: join(directory!, image + '-bubble.png'),
      animations: 'disabled'
    });
    await bot.locator('button#pet').press('Escape');
    await expect(bot.locator('#inbox .stats')).toBeHidden();
  }
  await test.step('Bot checks the shared order guard for runs and target notifications', async () => {
    const now = Date.now();
    const models = ['First', 'Second'].map((name, index) => ({
      name,
      id: String(index),
      modelId: name,
      protocol: 'OPENAI_RESPONSES',
      reasoningEfforts: ['medium'],
      defaultReasoningEffort: 'medium'
    }));
    await page.route('**/api/mar-agent/models', (r) => r.fulfill({ json: { models } }));
    await page.route('**/api/notifications', (r) =>
      r.fulfill({
        json: {
          notifications: [
            {
              id: 'bot-notice',
              kind: 'schedule',
              title: 'Bot target',
              message: 'Review this task',
              createdAt: now,
              updatedAt: now,
              expiresAt: now + 300000,
              read: true,
              target: {
                targetType: 'SCHEDULED_TASK',
                nodeId: 'node-1',
                workspaceId: 'workspace-1',
                taskId: 'task-1',
                taskName: 'Review',
                reference: { kind: 'occurrence', id: 'attempt-1' }
              }
            }
          ],
          recentRuns: [
            {
              nodeId: 'node-1',
              workspaceId: 'workspace-1',
              sessionId: 'session-1',
              sessionTitle: 'Bot review',
              runId: 'run-1',
              runner: 'codex',
              status: 'RUNNING',
              createdAt: now,
              startedAt: now,
              completedAt: null,
              sortAt: now,
              updatedAt: now,
              version: 1
            }
          ]
        }
      })
    );
    await page.goto('/console?view=settings');
    await page.getByRole('button', { name: '我的模型顺序', exact: true }).click();
    const editor = page.getByTestId('personal-model-order');
    const openRun = async () => {
      await bot.locator('button#pet').click();
      await bot.locator('#inbox nav button').last().click();
      await bot.locator('#inbox article button').filter({ hasText: 'Bot review' }).click();
    };
    await editor.getByRole('button', { name: '调整我的顺序' }).click();
    await editor.getByRole('button', { name: '向上移动 Second' }).click();
    await openRun();
    const dialog = page.locator('.mar-message-box');
    await expect(dialog).toHaveCount(1);
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(editor.getByRole('listitem').first()).toContainText('Second');
    const gate = Promise.withResolvers<void>();
    let writes = 0;
    await page.route('**/api/mar-agent/models/order', async (r) => {
      writes++;
      await gate.promise;
      await r.fulfill({ status: 204 });
    });
    try {
      await editor.getByRole('button', { name: '保存排序' }).click();
      await expect.poll(() => writes).toBe(1);
      await openRun();
      await expect(editor.getByRole('button', { name: '保存排序' })).toBeDisabled();
      await expect(dialog).toHaveCount(0);
    } finally {
      gate.resolve();
    }
    await expect(editor.getByRole('button', { name: '调整我的顺序' })).toBeVisible();
    expect(writes).toBe(1);
    await editor.getByRole('button', { name: '调整我的顺序' }).click();
    await editor.getByRole('button', { name: '向上移动 Second' }).click();
    const lookup = '**/api/agent-sessions/session-1?nodeId=node-1';
    await page.route(lookup, (r) =>
      r.fulfill({ status: 404, json: { code: 'SESSION_NOT_FOUND', message: 'Session not found' } })
    );
    await openRun();
    const failed = page.waitForResponse(
      (r) => r.url().endsWith('session-1?nodeId=node-1') && r.status() === 404
    );
    await dialog.getByRole('button', { name: '放弃修改' }).click();
    await failed;
    await expect(editor.getByRole('listitem').first()).toContainText('Second');
    await expect(editor.getByRole('button', { name: '保存排序' })).toBeEnabled();
    await page.unroute(lookup);
    const delayed = Promise.withResolvers<void>();
    await page.route(
      lookup,
      async (r) => {
        await delayed.promise;
        await r.fulfill({ json: { session: { id: 'session-1', workspaceId: 'workspace-1' } } });
      },
      { times: 1 }
    );
    await openRun();
    const oldRequest = page.waitForRequest((r) => r.url().endsWith('session-1?nodeId=node-1'));
    try {
      await dialog.getByRole('button', { name: '放弃修改' }).click();
      await oldRequest;
      await page
        .getByRole('navigation', { name: '设置菜单' })
        .getByRole('button', { name: '外观', exact: true })
        .click();
      await dialog.getByRole('button', { name: '取消' }).click();
    } finally {
      delayed.resolve();
    }
    const resolved = await (await oldRequest).response();
    expect(resolved?.ok()).toBe(true);
    await resolved!.finished();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    );
    await expect(editor.getByRole('listitem').first()).toContainText('Second');
    await expect(editor.getByRole('button', { name: '保存排序' })).toBeEnabled();
    const pending = Promise.withResolvers<void>();
    await page.route(lookup, async (r) => {
      await pending.promise;
      await r.fulfill({ json: { session: { id: 'session-1', workspaceId: 'workspace-1' } } });
    });
    await openRun();
    const read = page.waitForRequest((r) => r.url().endsWith('session-1?nodeId=node-1'));
    await dialog.getByRole('button', { name: '放弃修改' }).click();
    try {
      await read;
      await editor.getByRole('button', { name: '向下移动 Second' }).click();
    } finally {
      pending.resolve();
    }
    await page.unroute(lookup);
    await expect(editor.getByRole('listitem').first()).toContainText('First');
    await editor.getByRole('button', { name: '向上移动 Second' }).click();
    const openNotice = async () => {
      await bot.locator('button#pet').click();
      await bot.locator('#inbox nav button').first().click();
      await bot.locator('#inbox article button').filter({ hasText: 'Bot target' }).click();
    };
    await openNotice();
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(editor.getByRole('listitem').first()).toContainText('Second');
    await page.route('**/api/automation-runs/attempt-1?*', (r) =>
      r.fulfill({
        json: {
          occurrence: {
            occurrenceId: 'attempt-1',
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            taskId: 'task-1',
            taskName: 'Review',
            status: 'FAILED',
            createdAt: now
          }
        }
      })
    );
    await openNotice();
    await dialog.getByRole('button', { name: '放弃修改' }).click();
    await expect(page).toHaveURL(/view=automations/);
    await expect(editor).not.toBeAttached();
    await expect(dialog).toHaveCount(0);
    await page.unroute('**/api/automation-runs/attempt-1?*');
    await page.unroute('**/api/notifications');
    await page.unroute('**/api/mar-agent/models');
    await page.unroute('**/api/mar-agent/models/order');
  });
  await page.goto('/console?extensions=off');
  await expect(shell).toBeVisible();
  await expect(bot).toHaveCount(0);
  await expect(shell).toHaveCSS('background-image', 'none');
  await page.goto('/console?view=conversations');
  await expect(bot).toHaveCount(1);
  const { base, snapshotId } = installed[1]!;
  const release = async (action: string, expectedPublishedSnapshotId: string | null) => {
    const res = await page.request.post(base + '/' + action, {
      headers: await owner.headers(),
      data: { snapshotId, expectedPublishedSnapshotId }
    });
    expect(res.ok()).toBe(true);
  };
  await release('publish', null);
  await page.reload();
  await expect(bot).toHaveCount(1);
  await release('unpublish', snapshotId);
  await release('publish', null);
  await page.goto('/console?view=management&management=mini-apps');
  await manager.getByRole('button', { name: '我的应用', exact: true }).click();
  await expect(manager.getByRole('listitem').filter({ hasText: 'MAR Bot' })).toBeVisible();
  const theme = manager.getByRole('listitem').filter({ hasText: 'MAR Theme' });
  await expect(theme).toBeVisible();
  await expect(manager.getByRole('switch', { name: /MAR Bot/ })).not.toBeChecked();
  await expect(manager.getByRole('switch', { name: /MAR Theme/ })).toBeChecked();
  await theme.getByRole('button', { name: 'MAR Theme', exact: true }).click();
  const detail = page.getByRole('dialog', { name: '应用详情' });
  await expect(detail.getByRole('switch')).toBeChecked();
  await expect(detail).not.toContainText('分享链接');
  await detail.getByRole('switch').click();
  await expect(detail.getByRole('switch')).not.toBeChecked();
  await expect(theme).toBeVisible();
  await detail.getByRole('switch').click();
  await page.getByRole('button', { name: '启用扩展', exact: true }).click();
  await expect(detail.getByRole('switch')).toBeChecked();
  await page.keyboard.press('Escape');
  await theme.getByRole('switch').click();
  await expect(theme.getByRole('switch')).not.toBeChecked();
  await expect(theme).toBeVisible();
  await expect(bot).toHaveCount(0);
  for (const { base } of installed)
    expect((await page.request.delete(base, { headers: await owner.headers() })).status()).toBe(
      204
    );
});

import {
  prepareMiniAppPackage,
  exportMiniAppPackage
} from '../../packages/server-core/src/mini-apps/mini-app-package.js';
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import { NodeConnector } from '../../mar-node/src/connector.js';
import { NodeDatabase } from '../../mar-node/src/database.js';
import { unavailableCapabilities } from '../../mar-node/src/capabilities.js';
import type { NodeRuntimeState } from '../../mar-node/src/runtime-state.js';
import type { WorkbenchOperatorControl } from '../../mar-node/src/service/workbench-operator.js';
test('Workbench debugging grants share a page across navigation and reject concurrent or stale commands', async ({
  owner,
  page
}) => {
  test.setTimeout(60000);
  const headers = await owner.headers();
  const token = await page.request.post('/api/node-registration-tokens', {
    headers,
    data: { displayName: 'Operator test' }
  });
  expect(token.ok()).toBe(true);
  const root = await mkdtemp(join(tmpdir(), 'mar-op-'));
  const project = join(root, 'project');
  await mkdir(project);
  const server = new URL(owner.origin);
  server.port = process.env['MAR_E2E_SERVER_PORT'] ?? String(Number(server.port) + 1);
  const env = {
    HOME: process.env['HOME'],
    CODEX_HOME: process.env['CODEX_HOME'],
    XDG_DATA_HOME: process.env['XDG_DATA_HOME']
  };
  process.env['HOME'] = root;
  process.env['CODEX_HOME'] = join(root, '.codex');
  process.env['XDG_DATA_HOME'] = join(root, 'data');
  const connector = new NodeConnector({
    configPath: join(root, 'node.json'),
    config: {
      serverUrl: server.origin,
      allowedRoots: [root],
      dataDirectory: join(root, 'data'),
      registrationToken: (await token.json()).token
    },
    capabilities: unavailableCapabilities(),
    reconnect: true,
    database: new NodeDatabase(':memory:', 'operator')
  });
  const { operator: control, runtime } = connector as unknown as {
    operator: WorkbenchOperatorControl;
    runtime: NodeRuntimeState;
  };
  const user = 1;
  try {
    await connector.start();
    let nodeId = '';
    await expect
      .poll(async () => {
        const res = await page.request.get('/api/nodes');
        nodeId =
          (await res.json()).nodes.find(
            (n: { displayName: string; connected: boolean }) =>
              n.connected && n.displayName === 'Operator test'
          )?.id ?? '';
        return nodeId;
      })
      .not.toBe('');
    const ws = await page.request.post('/api/workspaces', {
      headers,
      data: { nodeId, path: project }
    });
    expect(ws.status()).toBe(201);
    const workspace = (await ws.json()).workspace;
    const { openJsonlSessionStore } = await import('../../mar-agent/dist/session-store.js');
    const store = await openJsonlSessionStore(root);
    async function seed(customTitle: string, prompt: string) {
      const { id } = await store.createSession({ workspace: project, title: customTitle });
      const turnId = randomUUID();
      await store.append(id, {
        type: 'turn.user',
        turnId,
        executionId: turnId,
        payload: { prompt, clientMessageId: turnId }
      });
      await store.append(id, {
        type: 'execution.completed',
        turnId,
        executionId: turnId,
        payload: {
          type: 'execution.completed',
          turnId,
          executionId: turnId,
          sessionId: id,
          eventId: randomUUID(),
          timestamp: new Date().toISOString(),
          sequence: 1
        }
      });
      return runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: project,
        externalSessionId: id,
        nativeControl: 'MAR_MANAGED',
        customTitle
      });
    }
    const session = await seed('Operator sample', '请检查工作台的页面切换和操作反馈。');
    const peer = await seed('Review notes', '整理本周的发布说明，列出上线前需要检查的事项。');
    await store.close();
    const target = { nodeId, workspaceId: workspace.id, sessionId: session.id };
    const path = '/api/workbench/operator';
    async function tab(p: typeof page) {
      const id = Promise.withResolvers<string>();
      const events: string[] = [];
      p.on('websocket', (socket) =>
        socket.on('framereceived', ({ payload }) => {
          if (typeof payload !== 'string' || !payload.startsWith('{')) return;
          const data = JSON.parse(payload);
          if (data.type === 'workbench.ready') id.resolve(data.workbenchConnectionId);
          if (data.type === 'operator.call') events.push(data.requestId);
        })
      );
      await p.goto(
        owner.origin +
          '/console?node=' +
          nodeId +
          '&workspace=' +
          workspace.id +
          '&session=' +
          session.id
      );
      return { connectionId: await id.promise, events };
    }
    await page.addInitScript(() => {
      window.WebSocket = class extends WebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          this.addEventListener('message', (event) => {
            if (typeof event.data === 'string' && event.data.includes('"workbench.ready"'))
              Object.assign(window, { disconnectTestTab: () => this.close() });
          });
        }
      };
    });
    const first = await tab(page);
    const secondPage = await page.context().newPage();
    const second = await tab(secondPage);
    const bind = async (connectionId: string) =>
      page.request.post(path, { headers: await owner.headers(), data: { connectionId, target } });
    const tree = page.locator('.workspace-tree');
    await tree.getByRole('button', { name: 'Operator test', exact: true }).click({ timeout: 5000 });
    await tree.getByRole('button', { name: 'project', exact: true }).click({ timeout: 5000 });
    await page
      .locator('.session-list .session-link')
      .filter({ hasText: 'Operator sample' })
      .click({ timeout: 5000 });
    const title = page.locator('.conversation-title-button').filter({ hasText: 'Operator sample' });
    await title.click();
    const allow = page.getByRole('menuitem', { name: '允许调试工作台' });
    await allow.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Operator sample');
    await expect(dialog).toContainText('此浏览器');
    await expect(dialog).not.toContainText(session.id);
    const bound = () =>
      page.waitForResponse((r) => r.url().endsWith(path) && r.ok(), { timeout: 12000 });
    const [initial] = await Promise.all([
      bound(),
      dialog.getByRole('button', { name: '允许调试工作台' }).click()
    ]);
    const terminal = initial.request().postDataJSON().terminalId;
    expect(terminal).toBeTruthy();
    await expect(page.locator('.operator-status')).toHaveCount(0);
    expect((await bind(second.connectionId)).status()).toBe(409);
    expect(
      await control.local(user, workspace.id, 'wrong', randomUUID(), tmpdir())
    ).toBeUndefined();
    const lease = await control.local(user, workspace.id, session.id, randomUUID(), tmpdir());
    expect(lease).toBeDefined();
    try {
      const cli = async (...args: string[]) =>
        JSON.parse(
          (
            await promisify(execFile)('mar-workbench', args, {
              env: {
                ...lease!.environment,
                PATH: lease!.environment.PATH + ':' + process.env['PATH']
              },
              timeout: 8000
            })
          ).stdout
        );
      expect((await cli('describe')).authorized).toEqual(target);
      expect(first.events).toHaveLength(1);
      const status = page.locator('.operator-status');
      await expect(status).toContainText('Operator sample');
      const peerSelector = `[data-session-id="${peer.id}"] .session-link`;
      const ownSelector = `[data-session-id="${session.id}"] .session-link`;
      await page.locator(peerSelector).click();
      expect(await cli('describe')).toMatchObject({ authorized: target, sessionId: peer.id });
      await cli('click', '--selector', ownSelector);
      await expect(title).toBeVisible();
      await cli('click', '--selector', peerSelector);
      const peerTitle = page
        .locator('.conversation-title-button')
        .filter({ hasText: 'Review notes' });
      await expect(peerTitle).toBeVisible();
      await expect(page.locator('.composer-input')).toBeEditable();
      const text = '请检查发布说明，标注还需要补充的步骤。';
      await cli('fill', '--selector', '.composer-input', '--value', text);
      const capture = async (name: string) => {
        const dir = process.env['MAR_OPERATOR_SCREENSHOTS'];
        if (dir) await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' });
      };
      await capture('operate');
      if (process.env['MAR_OPERATOR_SCREENSHOTS']) {
        const before = page.viewportSize()!;
        await page.setViewportSize({ width: 390, height: 844 });
        await cli('describe');
        await capture('mobile');
        await page.setViewportSize(before);
        const expand = page.getByRole('button', { name: '展开侧栏', exact: true });
        if (await expand.isVisible()) await expand.click();
      }
      const sent = page.waitForRequest(
        (r) =>
          r.url().endsWith('/api/agent-sessions/' + peer.id + '/messages') && r.method() === 'POST',
        { timeout: 5000 }
      );
      await page.route('**/api/agent-sessions/' + peer.id + '/messages', (route) =>
        route.fulfill({
          json: {
            session: peer,
            run: {
              id: randomUUID(),
              sessionId: peer.id,
              workspaceId: workspace.id,
              status: 'SUCCEEDED',
              recoveryState: 'NONE',
              clientMessageId: route.request().postDataJSON().clientMessageId
            },
            delivery: 'STARTED'
          }
        })
      );
      await cli('click', '--selector', '.composer-send-button');
      expect((await sent).postDataJSON().content).toBe(text);
      expect(await cli('describe')).toMatchObject({
        authorized: target,
        sessionId: peer.id,
        runStatus: 'SUCCEEDED'
      });
      await peerTitle.click();
      await allow.click();
      const [peerBound] = await Promise.all([
        bound(),
        dialog.getByRole('button', { name: '允许调试工作台' }).click()
      ]);
      expect(peerBound.request().postDataJSON().terminalId).toBe(terminal);
      const another = await control.local(user, workspace.id, peer.id, randomUUID(), tmpdir());
      expect(another).toBeDefined();
      try {
        const otherCli = () =>
          promisify(execFile)('mar-workbench', ['describe'], {
            env: {
              ...another!.environment,
              PATH: another!.environment.PATH + ':' + process.env['PATH']
            },
            timeout: 8000
          });
        const start = first.events.length;
        const wait = cli('wait-for', '--selector', '#after-operator-wait', '--timeout', '5000');
        await expect.poll(() => first.events.length).toBeGreaterThan(start);
        await expect(otherCli()).rejects.toThrow('OPERATOR_BUSY');
        await page.evaluate(() => {
          const el = document.createElement('button');
          el.id = 'after-operator-wait';
          el.innerText = 'ready';
          document.body.append(el);
        });
        await wait;
        expect(JSON.parse((await otherCli()).stdout).authorized.sessionId).toBe(peer.id);
        await expect(status).toContainText('Review notes');
        await status.getByRole('button', { name: '撤销授权' }).click();
        await expect(otherCli()).rejects.toThrow('revoked');
      } finally {
        await another?.close();
      }
      await cli('click', '--selector', ownSelector);
      await expect(title).toBeVisible();
      expect((await cli('describe')).authorized).toEqual(target);

      await page.getByRole('radio', { name: '对话', exact: true }).check({ timeout: 3500 });
      await page
        .getByRole('button', { name: '新建对话', exact: true })
        .first()
        .click({ timeout: 4000 });
      expect(await cli('describe')).toMatchObject({ authorized: target, page: 'conversations' });
      await capture('chat');
      for (const name of ['管理', '工作']) {
        await page
          .locator('.activity-rail')
          .getByRole('button', { name, exact: true })
          .first()
          .click({ timeout: 4000 });
        expect((await cli('describe')).authorized).toEqual(target);
        if (name === '管理') await capture('management');
      }
      await page.getByRole('tab', { name: /project/ }).click({ timeout: 4000 });
      await page.locator(ownSelector).click({ timeout: 4000 });
      await expect(title).toBeVisible();
      const directory = process.env['MAR_TEST_EXTENSION_DIR'];
      if (directory)
        for (const name of ['mar-theme', 'mar-bot']) {
          const upload = async (url: string, data: Buffer) => {
            const res = await page.request.post('/api/experimental/apps' + url, {
              headers: { ...(await owner.headers()), 'content-type': 'application/zip' },
              data
            });
            expect(res.ok()).toBe(true);
            return res.json();
          };
          const bytes = await readFile(join(directory, name + '.zip'));
          const { appId, draftSnapshotId } = await upload('?creationId=' + randomUUID(), bytes);
          const before = await cli('extension', 'preview', appId, '--snapshot', draftSnapshotId);
          expect(before.instanceId).toBeTruthy();
          expect(await cli('extension', 'preview', appId, '--snapshot', draftSnapshotId)).toEqual(
            before
          );
          const shell = page.locator('.console-shell');
          const pet = page.locator('[data-mar-bot]');
          if (name === 'mar-theme')
            await expect(shell).toHaveCSS('background-image', /night[.]webp/);
          else await expect(pet).toHaveCount(1);
          const files = new Map(prepareMiniAppPackage(bytes).files);
          const file = name === 'mar-theme' ? 'theme.css' : 'extension.js';
          files.set(file, Buffer.concat([files.get(file)!, Buffer.from('\n/* next draft */')]));
          const updated = await upload(
            '/' + appId + '/snapshots?expectedDraftSnapshotId=' + draftSnapshotId,
            exportMiniAppPackage({ files })
          );
          const next = await cli(
            'extension',
            'preview',
            appId,
            '--snapshot',
            updated.draftSnapshotId
          );
          expect(next.instanceId).not.toBe(before.instanceId);
          if (name === 'mar-bot') await expect(pet).toHaveCount(1);
          expect((await cli('describe')).extensions).toMatchObject([
            { source: 'agent', snapshotId: updated.draftSnapshotId }
          ]);
          await cli('extension', 'stop', appId, '--instance', next.instanceId);
          await expect(pet).toHaveCount(0);
          await expect(shell).toHaveCSS('background-image', 'none');
          expect(
            (
              await page.request.delete('/api/experimental/apps/' + appId, {
                headers: await owner.headers()
              })
            ).status()
          ).toBe(204);
        }
      expect(second.events).toEqual([]);
      const channel = (
        connector as unknown as { controlChannel: { connection(): { terminate(): void } } }
      ).controlChannel;
      const reconnect = bound();
      channel.connection().terminate();
      await reconnect;
      expect((await cli('describe')).authorized).toEqual(target);
      const [recovered] = await Promise.all([
        bound(),
        page.evaluate(() =>
          (window as unknown as { disconnectTestTab(): void }).disconnectTestTab()
        )
      ]);
      const oldBinding = (await recovered.json()).bindingId;
      expect(oldBinding).toBeTruthy();
      expect((await cli('describe')).authorized).toEqual(target);
      expect(second.events).toEqual([]);
      const [refreshed] = await Promise.all([bound(), page.reload()]);
      expect(refreshed.request().postDataJSON().terminalId).toBe(terminal);
      expect((await refreshed.json()).bindingId).not.toBe(oldBinding);
      await page.request.delete(path + '/' + oldBinding, { headers: await owner.headers() });
      expect((await cli('describe')).authorized).toEqual(target);
      await title.click();
      await expect(page.getByRole('menuitem', { name: '撤销调试授权' })).toBeVisible();
      await page.keyboard.press('Escape');
      const shared = await control.local(user, workspace.id, session.id, randomUUID(), tmpdir());
      expect(shared).toBeDefined();
      const uploadPreview = await page.request.post(
        '/api/experimental/apps?creationId=' + randomUUID(),
        {
          headers: { ...(await owner.headers()), 'content-type': 'application/zip' },
          data: exportMiniAppPackage({
            files: new Map([
              [
                'app.json',
                Buffer.from(
                  JSON.stringify({ name: 'Shared preview', extension: { entry: 'shared.css' } })
                )
              ],
              ['shared.css', Buffer.from(':root{--shared-preview:active}')]
            ])
          })
        }
      );
      expect(uploadPreview.ok()).toBe(true);
      const { appId, draftSnapshotId } = await uploadPreview.json();
      try {
        const { stdout } = await promisify(execFile)(
          'mar-workbench',
          ['extension', 'preview', appId, '--snapshot', draftSnapshotId],
          {
            env: {
              ...shared!.environment,
              PATH: shared!.environment.PATH + ':' + process.env['PATH']
            },
            timeout: 8000
          }
        );
        const instance = JSON.parse(stdout).instanceId;
        const resource = `/api/experimental/apps/${appId}/extensions/${user}/${draftSnapshotId}/${instance}/shared.css`;
        const exit = page.locator('.preview-controls').getByRole('button', { name: '退出预览' });
        await expect(exit).toBeVisible();
        await capture('preview');
        await secondPage.getByRole('button', { name: '设置', exact: true }).first().click();
        await secondPage.getByRole('button', { name: '开发者模式', exact: true }).click();
        const developer = secondPage.locator('.settings-panel').filter({ hasText: '工作台调试' });
        await expect(developer.getByRole('tab', { name: '工作台调试' })).toBeVisible();
        await expect(developer.getByText('Operator sample', { exact: true })).toBeVisible();
        await expect(developer).not.toContainText(session.id);
        await expect(developer.getByRole('button', { name: '允许调试工作台' })).toHaveCount(0);
        await developer.getByRole('button', { name: '撤销授权' }).click();
        await expect(cli('describe')).rejects.toThrow('revoked');
        await title.click();
        await expect(allow).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(developer).not.toContainText('Operator sample');
        await expect
          .poll(
            async () =>
              !!(await page.evaluate(() =>
                getComputedStyle(document.documentElement).getPropertyValue('--shared-preview')
              ))
          )
          .toBe(true);
        expect((await page.request.get(resource)).status()).toBe(200);
        await exit.click();
        await expect(exit).toHaveCount(0);
        await expect.poll(async () => (await page.request.get(resource)).status()).toBe(403);
      } finally {
        await shared?.close();
      }
      await page.reload();
      await title.click();
      await expect(allow).toBeVisible();
      await expect
        .poll(async () => {
          const stale = await control.local(user, workspace.id, session.id, randomUUID(), tmpdir());
          await stale?.close();
          return !!stale;
        })
        .toBe(false);
    } finally {
      await lease?.close();
      await secondPage.close();
    }
  } finally {
    if (!page.isClosed()) await page.goto('about:blank');
    await connector.stop();
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
