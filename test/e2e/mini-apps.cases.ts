import { checkNotesToast, checkWidgetFeedback } from './support/mini-app-feedback.js';
import { test } from './support/mini-apps-fixture.js';
import type { MiniAppFrame } from './support/mini-app-runtime.js';
import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { zip } from '../../packages/server-core/test/support/connector-zip.js';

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
        document.body.dataset.exitFilter =
          event.target.querySelector<HTMLInputElement>('.mar-quick-filter input')?.value;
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
  const details = page.getByRole('dialog', { name: '应用详情' });
  await controls.getByRole('button', { name: 'Controls', exact: true }).press('Enter');
  async function exportDraft(surface: typeof details) {
    const saved = page.waitForEvent('download');
    await surface.getByRole('button', { name: '下载 ZIP' }).click();
    const download = await saved;
    expect(download.suggestedFilename()).toBe('mini-app.zip');
    expect(await download.failure()).toBeNull();
    const preview = surface.locator('.activity-preview:visible');
    await expect(preview).toContainText('传输完成');
    await expect(preview).toContainText('mini-app.zip');
  }
  await exportDraft(details);
  await details.getByRole('button', { name: '更新 ZIP' }).click();
  const chooser = page.waitForEvent('filechooser');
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
  await exportDraft(dialog.filter({ hasText: '另存为新应用' }));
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
    if (!(await menuButton.count())) {
      await grid.getByRole('button', { name: '更多操作', exact: true }).click();
      await page.getByRole('menuitem', { name: '进入编辑模式', exact: true }).click();
    }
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
    await page
      .locator('.mar-message-box')
      .getByRole('button', { name: '撤销', exact: true })
      .click();
    await expect(publicLink).toHaveCount(0);
    await expect(shareDialog.getByText('暂无分享链接')).toBeVisible();
    // Revocation updates the open dialog locally. Reopening performs the next list read.
    await shareDialog.getByText('关闭', { exact: true }).click();
    await expect(shareDialog).not.toBeVisible();
    await page.route('**/api/experimental/apps/*/shares', (route) => route.abort(), { times: 1 });
    await details.getByRole('button', { name: '分享', exact: true }).click();
    await expect(shareDialog.getByRole('status')).toHaveText('加载失败');
    const retryShares = shareDialog.getByRole('button', { name: '重试', exact: true });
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
  await grid.getByRole('button', { name: '更多操作', exact: true }).press('Enter');
  await page.getByRole('menuitem', { name: '进入编辑模式', exact: true }).press('Enter');
  await expect(grid.getByRole('button', { name: '更多操作', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(actions).toBeFocused();
  await actions.press('Enter');
  await expect(page.getByRole('menuitem', { name: '配置' })).toBeVisible();

  await expect(page.locator('.mini-app-widget iframe')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(actions).toBeVisible();
  await grid.getByRole('button', { name: '更多操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '退出编辑模式' }).click();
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
  await checkWidgetFeedback(widget, dialog, 'Example');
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
  test.setTimeout(60000);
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
  const body = notebookFrame.locator('#body .ProseMirror');
  const widgetEntry = () => page.locator('.mini-app-widget iframe').getAttribute('src');
  const rows = notebookFrame.locator('.entries article');
  await expect(rows.first()).toContainText('速记');
  await rows.first().locator('.summary').click();
  await expect(body).toBeEditable();
  const firstEntry = await widgetEntry();
  expect(firstEntry).toMatch(/^\/api\/experimental\/app-resources\/[\w-]+\/index\.html$/);
  await expect(page.locator('body')).toHaveAttribute('data-widget-motion', 'enter');
  await expect(body).toHaveAccessibleName('速记');
  await expect(launcher).toHaveAttribute('aria-expanded', 'false');
  await expect(notebookFrame.locator('.popup')).toBeHidden();
  await body.click();
  await expect(body).toBeFocused();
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
  await expect(body).toHaveText('saved across close');
  await body.click();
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
  await expect(body).toHaveText('saved across close');
  expect(await widgetEntry()).toBe(firstEntry);
  await expect(widget.getByRole('progressbar')).toHaveCount(0);
  await expect(notebookFrame.locator('output')).toHaveText('已同步');
  await expect(page.getByText('本次运行已结束，请从工作台重新打开。')).toHaveCount(0);
  await expect(page.getByText(/未确认小窗/)).toHaveCount(0);
  await notebookFrame.locator('section.detail .back').click();
  const checkNameDialog = async (frame: typeof notebookFrame) => {
    await frame.getByRole('button', { name: '新建清单' }).click();
    const dialog = frame.getByRole('dialog', { name: '新建清单' });
    await expect(dialog.getByText('便签', { exact: true })).toHaveCount(0);
    const field = dialog.getByRole('textbox', { name: '清单名称' });
    await expect(field).toBeFocused();
    await expect(field).toHaveCSS('outline-style', 'none');
    expect(
      await dialog.evaluate((el) => {
        const rect = (selector: string) => el.querySelector(selector)!.getBoundingClientRect();
        const body = rect('.mar-ui-dialog__body');
        return Math.max(
          Math.abs(rect('.mar-ui-dialog__title').left - body.left),
          Math.abs(rect('.mar-ui-dialog__close').right - body.right)
        );
      })
    ).toBeLessThan(1);
    await expect(dialog.getByRole('button', { name: '确定' })).toBeDisabled();
    await field.fill('  ');
    await field.press('Enter');
    await expect(dialog.getByText('请输入名称')).toBeVisible();
    await field.fill('取消创建');
    await expect(dialog.locator('label')).toContainText('清单名称');
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toBeHidden();
    await expect(frame.locator('nav')).not.toContainText('取消创建');
  };
  await notebookFrame.locator('.middle header button').first().click();
  await checkNameDialog(notebookFrame);
  await notebookFrame.locator('nav .back').click();
  await notebookFrame.locator('#add').click();
  await expect(notebookFrame.locator('.title')).toHaveValue('未命名 1');
  await expect(body).toBeFocused();
  await body.fill('first draft');
  await notebookFrame.locator('.title').fill('renamed');
  await expect(notebookFrame.locator('output')).toHaveText('已同步');
  await notebookFrame.locator('section.detail .back').click();
  await rows.last().click({ button: 'right' });
  await notebookFrame.locator('.popup').getByRole('button', { name: '高', exact: true }).click();
  await expect(rows.last()).toHaveClass(/p3/);
  await rows.last().locator('.summary').click();
  await expect(body).toHaveText('first draft');
  await expect(notebookFrame.locator('output')).toHaveText('已同步');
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
    await expect(mobile.locator('.title')).toHaveValue('renamed');
    await expect(phone.locator('.mini-app-page iframe')).toHaveCSS('height', '844px');
    await expect(phone.locator('.mini-app-page iframe')).toHaveCSS('width', '390px');
    const mobileEditor = mobile.locator('#body .ProseMirror');
    await expect(mobileEditor).toHaveText('first draft');
    // Keep both instances mounted. A remote prefix should map the caret, not replace the editor.
    await body.focus();
    await body.press('End');
    await page.keyboard.insertText('!');
    await expect(mobileEditor).toHaveText('first draft!');
    await body.press('Home');
    await body.press('ArrowRight');
    await body.press('ArrowRight');
    await body.evaluate((el) => el.setAttribute('data-live-test', 'initial'));
    await mobileEditor.fill('prefix first draft!');
    await expect(body).toHaveText('prefix first draft!');
    await expect(body).toHaveAttribute('data-live-test', 'initial');
    await expect(body).toBeFocused();
    expect(await body.evaluate(() => getSelection()?.anchorOffset)).toBe(9);
    await body.press('Control+z');
    await expect(body).toHaveText('prefix first draft');
    await expect(mobileEditor).toHaveText('prefix first draft');
    await mobile.locator('#more').click();
    await expect(mobile.locator('.popup')).toBeVisible();
    await mobileEditor.click({ position: { x: 10, y: 10 } });
    await expect(mobile.locator('.popup')).toBeHidden();
    await mobile.locator('#more').click();
    await mobile.locator('.popup').getByText('转换为任务').click();
    await expect(mobile.locator('output')).toHaveText('已同步');
    await widget.getByRole('button', { name: '关闭' }).click();
    await expect(widget).toHaveCount(0);
    await mobileEditor.fill('from mobile');
    await expect(mobile.locator('output')).toHaveText('已同步');
    await openNotebook();
    await expect(body).toHaveText('from mobile');
  } finally {
    await phone.close();
  }
  await expect.poll(width).toBe(initialWidth + 56);
  {
    const capture = await page.context().newPage();
    await capture.setViewportSize({ width: 1360, height: 840 });
    await capture.goto(new URL(`/apps/${appId}/`, owner.origin).href);
    const f = capture.frameLocator('iframe');
    await expect(f.locator('article').first()).toBeVisible();
    // Legacy single-key writers in separate live frames cannot overwrite a new record.
    for (const frame of [notebookFrame, f]) {
      expect(
        await frame.locator('main').evaluate(async () => {
          const store = (window as MiniAppFrame).mar.app.store;
          const key = 'notes/scratchpad';
          const seen = await store.get(key);
          try {
            await store.set(key, { body: 'legacy overwrite' }, { ifRevision: seen.revision });
            return 'accepted';
          } catch (error) {
            return (error as { code: string }).code;
          }
        })
      ).toBe('APP_FORMAT_REQUIRED');
    }
    await f.locator('main').evaluate(async () => {
      const store = (window as MiniAppFrame).mar.app.store;
      const iso = (n: number) => {
        const d = new Date();
        d.setDate(d.getDate() + n);
        return [
          d.getFullYear(),
          String(d.getMonth() + 1).padStart(2, '0'),
          String(d.getDate()).padStart(2, '0')
        ].join('-');
      };
      const lists = [
        ['inbox', '', ''],
        ['design', '产品设计', '工作'],
        ['research', '调研笔记', '工作'],
        ['meeting', '会议记录', '工作'],
        ['books', '阅读清单', '个人'],
        ['life', '生活计划', '个人']
      ].map(([id, name, group]) => ({ id, name, group, sort: 'manual', task: id === 'design' }));
      const seed: [string, string, number, number, string][] = [
        ['整理访谈记录', 'research', -1, 2, '16:00'],
        ['梳理便签交互细节', 'design', 0, 3, '10:30'],
        ['每周产品例会', 'meeting', 0, 2, '14:00'],
        ['阅读《设计心理学》', 'books', 0, 1, '19:30'],
        ['周末骑行路线', 'life', 0, 0, ''],
        ['检查发布说明', 'design', 0, 0, ''],
        ['确认下一轮测试范围', 'design', 1, 2, '09:00'],
        ['整理读书笔记', 'books', 2, 0, ''],
        ['同步产品原型', 'design', 0, 1, '09:00']
      ];
      const body =
        '## 体验目标\n\n把记录想法和安排任务放在同一个工作面。临时记下的内容，之后也可以转换成任务。\n\n## 交互检查\n\n- **快速记录**：输入标题，按 Enter 连续添加\n- **调整计划**：右键修改日期和优先级\n- **跨端编辑**：手机上接着写，返回后保留列表位置\n\n> 先记录，再整理。尽量让每一步都能撤销。';
      const linkedBody =
        '## 1\\.。 \\.plan/my_file.md\n\n**核对** [更新内容](https://example.com/' +
        'a'.repeat(100) +
        ') 和 `步骤`';
      const ops = seed.map(([title, list, n, priority, time], i) => ({
        op: 'set',
        key: 'notes/sample' + i,
        ifRevision: 0,
        value: {
          title,
          list,
          priority,
          time,
          date: iso(Number(n)),
          position: i,
          body:
            i === 1
              ? body
              : [
                  '提炼关键场景与共性问题',
                  '',
                  '回顾进展，确认下周安排',
                  '第三章 · 头脑中的知识与外界知识',
                  '',
                  linkedBody
                ][i] || '',
          ...(i === 5 ? { excerpt: linkedBody.slice(0, 90) } : {}),
          markdown: true,
          task: ![4, 7].includes(i),
          repeat: i === 2 ? 'weekly' : '',
          done: i === 8 ? Date.now() : 0
        }
      }));
      const { encodeNote } = await import('./notebook-index.js' as string);
      await store.batch([
        { op: 'set', key: 'lists', value: lists, ifRevision: (await store.get('lists')).revision },
        ...ops.map(encodeNote)
      ]);
    });
    await expect(f.locator('nav')).toContainText('产品设计');
    await f.locator('nav .navrow').first().click();
    await checkNameDialog(f);
    const listRow = f.locator('nav .navrow').filter({ hasText: '产品设计' });
    const listName = listRow.locator('.name');
    const transparent = 'rgba(0, 0, 0, 0)';
    await listName.hover();
    await expect(listRow).not.toHaveCSS('background-color', transparent);
    await expect(listName).toHaveCSS('background-color', transparent);
    const listMore = listRow.locator('.hover');
    await listMore.hover();
    await expect(listMore).not.toHaveCSS('background-color', transparent);
    const singleLine = f.locator('article').filter({ hasText: '周末骑行路线' });
    const rowLayout = () =>
      singleLine.evaluate((el) => [
        el.clientHeight,
        el.querySelector('.summary')!.clientWidth,
        el.nextElementSibling?.getBoundingClientRect().top
      ]);
    const beforeHover = await rowLayout();
    await singleLine.hover();
    await expect(singleLine.locator('.hover')).toHaveCSS('opacity', '1');
    await expect(singleLine.locator('.meta')).toBeVisible();
    expect(await rowLayout()).toEqual(beforeHover);
    expect(
      await f
        .locator('article + article')
        .first()
        .evaluate(
          (el) =>
            el.getBoundingClientRect().top -
            el.previousElementSibling!.getBoundingClientRect().bottom
        )
    ).toBeGreaterThanOrEqual(4);
    const target = f.locator('article').filter({ hasText: '梳理便签交互细节' });
    await expect(
      f.locator('article').filter({ hasText: '检查发布说明' }).locator('.summary small')
    ).toHaveText('1.。 .plan/my_file.md 核对 更新内容 和 步骤');
    const preview = target.locator('.summary small');
    await expect(preview).toContainText('体验目标');
    expect((await preview.innerText()).length).toBeLessThanOrEqual(90);
    const beforeOpen = await preview.innerText();
    await target.locator('.summary').click();
    await expect(preview).toHaveText(beforeOpen);
    await expect(f.locator('.ProseMirror h2').first()).toHaveText('体验目标');

    await expect(f.locator('main [title]')).toHaveCount(0);
    const detailTitle = f.locator('section.detail .title');
    await expect(detailTitle).toHaveCSS('font-weight', '600');
    expect(
      await detailTitle.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
    ).toBeLessThanOrEqual(17);
    const rowMore = target.getByRole('button', { name: '更多操作' });
    await target.hover();
    await rowMore.hover();
    expect(
      await rowMore.evaluate((el) => el.clientWidth === el.clientHeight && el.clientWidth >= 28)
    ).toBe(true);
    await expect(rowMore).not.toHaveAttribute('title');
    const tip = f.locator('.mar-tooltip[role=tooltip]');
    await expect(tip).toBeVisible();
    await expect(tip).toHaveText('更多操作');
    await rowMore.click();
    await expect(tip).toBeHidden();
    await expect(f.locator('.popup')).toBeVisible();
    await capture.keyboard.press('Escape');
    await expect(f.locator('.popup')).toBeHidden();
    await target.locator('.summary').hover();
    await target.locator('.summary').focus();
    await capture.keyboard.press('Tab');
    await expect(rowMore).toBeFocused();
    await expect(tip).toHaveText('更多操作');
    await expect(tip).toBeVisible();
    await capture.keyboard.press('Escape');
    await expect(tip).toBeHidden();
    await expect(rowMore).toBeFocused();

    await page.evaluate(() => localStorage.setItem('mar.theme', 'daylight'));
    await capture.reload();
    await expect(f.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(f.locator('.ProseMirror h2').first()).toHaveText('体验目标');
    await page.evaluate(() => localStorage.setItem('mar.theme', 'dark'));
    await capture.reload();
    await expect(f.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(f.locator('.ProseMirror h2').first()).toHaveText('体验目标');
    await target.click({ button: 'right' });
    await expect(f.locator('.popup')).toBeVisible();
    await f.locator('.popup').getByText('自选').click();
    await expect(f.locator('.popup .date-panel')).toBeVisible();
    const planSave = f.locator('.date-panel > .primary');
    await planSave.hover();
    await expect
      .poll(() =>
        planSave.evaluate((el) => {
          const style = getComputedStyle(el);
          const canvas = document.createElement('canvas').getContext('2d')!;
          function luminance(color: string) {
            canvas.fillStyle = color;
            canvas.fillRect(0, 0, 1, 1);
            const [r, g, b] = Array.from(canvas.getImageData(0, 0, 1, 1).data, (v) => v / 255).map(
              (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
            );
            return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! + 0.05;
          }
          luminance(getComputedStyle(el.closest('.popup')!).backgroundColor);
          const bg = luminance(style.backgroundColor),
            fg = luminance(style.color);
          return Math.max(bg / fg, fg / bg);
        })
      )
      .toBeGreaterThanOrEqual(4.5);
    await f.locator('.date-panel > .primary').filter({ hasText: '确定' }).click();
    await expect(f.locator('.popup')).toBeHidden();
    await expect(f.locator('output')).toHaveText('已同步');
    const motion = f.locator('main');
    await capture.emulateMedia({ reducedMotion: 'no-preference' });
    await motion.evaluate((el) => {
      el.addEventListener('transitionrun', (event) => {
        const panel = event.target as HTMLElement;
        if (['translate', 'margin-left'].includes((event as TransitionEvent).propertyName))
          panel.dataset.moved = 'yes';
      });
    });
    const trigger = f.locator('.middle header button').first();
    await trigger.click();
    await expect(f.locator('nav')).toHaveAttribute('data-moved', 'yes');
    await expect(f.locator('nav')).toBeHidden();
    await trigger.click();
    await expect(f.locator('nav')).toBeVisible();
    await capture.setViewportSize({ width: 390, height: 844 });
    await expect(f.locator('section.detail .back')).toBeVisible();
    await f.locator('section.detail .back').click();
    await expect(f.locator('section.detail')).toHaveAttribute('data-moved', 'yes');
    await expect(f.locator('section.detail')).toBeHidden();
    await expect(f.locator('.middle')).toHaveCSS('width', '390px');
    await trigger.click();
    await expect(f.locator('nav .back')).toBeVisible();
    await f.locator('nav .back').click();
    await expect(f.locator('nav')).toBeHidden();
    await expect(trigger).toBeFocused();
    for (const width of [320, 430, 768]) {
      await capture.setViewportSize({ width, height: 640 });
      if (width < 650) await expect(f.locator('.middle')).toHaveCSS('width', width + 'px');
      await trigger.click();
      await f.locator('nav .back').press('Escape');
      await expect(trigger).toBeFocused();
      await expect(f.locator('nav')).toBeHidden();
      expect(
        await motion.evaluate((el) => document.documentElement.scrollWidth === el.clientWidth)
      ).toBe(true);
    }
    await capture.setViewportSize({ width: 390, height: 844 });
    await capture.emulateMedia({ reducedMotion: 'reduce' });
    await expect
      .poll(() => motion.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches))
      .toBe(true);
    await trigger.click();
    await expect(f.locator('nav')).toBeVisible();
    expect(
      await motion.evaluate((el) =>
        el
          .getAnimations({ subtree: true })
          .filter((a) => a instanceof CSSTransition)
          .map((a) => a.transitionProperty)
      )
    ).toEqual([]);
    await f.locator('nav .back').click();
    await capture.emulateMedia({ reducedMotion: 'no-preference' });
    await capture.setViewportSize({ width: 464, height: 320 });
    await expect(f.locator('main')).toHaveCSS('width', '464px');
    await expect(f.locator('main')).toHaveCSS('height', '320px');
    await expect(f.locator('.middle')).toBeVisible();
    await capture.setViewportSize({ width: 1360, height: 840 });
    await capture.setViewportSize({ width: 320, height: 640 });
    await f.locator('.quick button').nth(1).click();
    await f.locator('.popup').getByText('自选').click();
    await f.locator('.date-panel .mar-ui-field-action').first().click();
    const calendarPopup = f.locator('.mar-ui-date-picker__popup');
    await expect(calendarPopup).toBeVisible();
    expect(
      await calendarPopup.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return r.left >= 0 && r.right <= innerWidth;
      })
    ).toBe(true);
    await capture.keyboard.press('Escape');
    await expect(calendarPopup).toBeHidden();
    await expect(f.locator('.date-panel')).toBeVisible();
    await capture.keyboard.press('Escape');
    await expect(f.locator('.popup')).toBeHidden();
    await capture.setViewportSize({ width: 1360, height: 840 });
    const navGap = await f
      .locator('nav .scroll > .navrow')
      .evaluateAll(
        (rows) => rows[1]!.getBoundingClientRect().top - rows[0]!.getBoundingClientRect().bottom
      );
    expect(navGap).toBeGreaterThanOrEqual(4);
    const quickInput = f.locator('.quick input');
    const localMinute = () =>
      capture.evaluate(() => {
        const d = new Date();
        return (
          [
            d.getFullYear(),
            String(d.getMonth() + 1).padStart(2, '0'),
            String(d.getDate()).padStart(2, '0')
          ].join('-') +
          ' ' +
          d.toTimeString().slice(0, 5)
        );
      });
    for (const kind of ['note', 'task']) {
      const start = await localMinute();
      if (kind === 'note') {
        await f.locator('.quick button').first().click();
        await f.locator('#add').click();
        await expect(f.locator('.ProseMirror')).toBeFocused();
        await f.locator('.title').fill('今日笔记');
      } else {
        await quickInput.fill('今日任务');
        await quickInput.press('Enter');
      }
      const end = await localMinute();
      expect([start, end]).toContain((await f.locator('section.detail .plan').innerText()).trim());
      await expect(f.locator('section.detail footer button').first()).toHaveText('收集箱');
      await expect(f.locator('section.detail .box')).toHaveCount(kind === 'task' ? 1 : 0);
      await expect(f.locator('output')).toHaveText('已同步');
    }
    const detailDate = f.locator('section.detail .plan');
    const initialPlan = (await detailDate.innerText()).trim();
    await detailDate.click();
    await planSave.click();
    await expect(detailDate).toHaveText(initialPlan);
    await detailDate.click();
    const taskRepeat = f
      .locator('.date-panel')
      .getByRole('combobox', { name: '重复', exact: true });
    await taskRepeat.click();
    await f.locator('.date-panel').getByRole('option', { name: '每天' }).click();
    await planSave.click();
    await expect(detailDate).toHaveText(initialPlan);
    await detailDate.click();
    await taskRepeat.click();
    await f.locator('.date-panel').getByRole('option', { name: '不重复' }).click();
    await planSave.click();
    await expect(detailDate).toHaveText(initialPlan);
    await detailDate.click();
    const planDate = f.locator('.date-panel .mar-ui-date-picker input').first();
    const clearPlanDate = async () => {
      await planDate.hover();
      await f.locator('.date-panel .mar-ui-date-picker__clear').click();
      await expect(planDate).toHaveValue('');
      await expect(f.locator('.date-panel').getByRole('combobox')).toHaveCount(0);
    };
    await clearPlanDate();
    await capture.keyboard.press('Escape');
    await expect(f.locator('.popup')).toBeHidden();
    await detailDate.click();
    await expect(planDate).toHaveValue((await localMinute()).slice(0, 10));
    await clearPlanDate();
    await planSave.click();
    await expect(detailDate).toHaveText('计划日期');
    await expect(f.locator('output')).toHaveText('已同步');
    await detailDate.click();
    await expect(planDate).toHaveValue('');
    await expect(f.locator('.date-panel .mar-ui-date-picker__clear')).toHaveCount(0);
    const shortcuts = f.locator('.date-shortcuts button');
    await expect(shortcuts).toHaveText(['今天', '明天', '下周一']);
    const baseDay = (await localMinute()).slice(0, 10);
    for (const n of [2, 1, 0]) {
      const d = new Date(baseDay + 'T12:00Z');
      d.setUTCDate(d.getUTCDate() + (n === 2 ? 8 - (d.getUTCDay() || 7) : n));
      await shortcuts.nth(n).click();
      await expect(planDate).toHaveValue(d.toISOString().slice(0, 10));
    }
    await expect(detailDate).toHaveText('计划日期');
    await planDate.fill('2032-12-30');
    await planDate.press('Enter');
    await expect(
      f.locator('.date-panel').getByRole('combobox', { name: '重复', exact: true })
    ).toHaveText('不重复');
    await capture.keyboard.press('Escape');
    await expect(f.locator('.popup')).toBeHidden();
    await f.locator('.quick button').nth(1).click();
    await f.locator('.popup').getByText('自选').click();
    const planner = f.locator('.date-panel');
    await expect(planner.locator('input[type=time], input[type=date]')).toHaveCount(0);
    const repeat = planner.getByRole('combobox', { name: '重复', exact: true });
    await expect(repeat).toHaveText('不重复');
    await repeat.click();
    await planner.getByRole('option', { name: '每天' }).click();
    await expect(planner.getByRole('spinbutton')).toHaveCount(0);
    await repeat.click();
    await planner.getByRole('option', { name: '自定义', exact: true }).click();
    const interval = planner.getByRole('spinbutton', { name: '每隔多少个单位' });
    await interval.fill('');
    await planSave.click();
    await expect(planner).toContainText('请输入 1 至 99 的整数');
    await capture.keyboard.press('Escape');
    await expect(f.locator('.popup')).toBeHidden();
    await f.locator('.quick button').nth(1).click();
    await f.locator('.popup').getByText('自选').click();
    await repeat.click();
    await planner.getByRole('option', { name: '自定义', exact: true }).click();
    await expect(planner).not.toContainText('请输入 1 至 99 的整数');
    await interval.fill('7');
    await interval.press('Tab');
    await expect(interval).toHaveValue('7');
    await expect(repeat).toHaveText('每 7 天');
    await planDate.fill('2032-12-30');
    await planDate.press('Enter');
    await planner.getByRole('combobox', { name: '重复单位' }).click();
    await planner.getByRole('option', { name: '个月', exact: true }).click();
    await interval.fill('5');
    await interval.press('Tab');
    await expect(repeat).toHaveText('每 5 个月');
    await expect(planner.getByRole('status')).toContainText('2033-05-30');
    await planner.getByRole('combobox', { name: '重复单位' }).click();
    await planner.getByRole('option', { name: '周', exact: true }).click();
    const weekdays = planner.locator('.choices button');
    await expect(weekdays.nth(4)).toHaveAttribute('aria-pressed', 'true');
    await weekdays.nth(4).click();
    await expect(weekdays.nth(4)).toHaveAttribute('aria-pressed', 'true');
    await weekdays.nth(5).click();
    await expect(planner.getByRole('status')).toContainText('2032-12-31');
    await planner.getByRole('combobox', { name: '重复单位' }).click();
    await planner.getByRole('option', { name: '个月', exact: true }).click();
    await expect(interval).toHaveValue('5');
    await planSave.hover();
    if (process.env['MAR_NOTES_SHOTS'])
      await capture.screenshot({ path: process.env['MAR_NOTES_SHOTS'] + '/repeat.png' });
    await planSave.click();
    await f.locator('.quick button').nth(1).click();
    await f.locator('.popup').getByText('自选').click();
    await expect(repeat).toHaveText('每 5 个月');
    await expect(interval).toHaveValue('5');
    const justOnce = planner.getByRole('checkbox', { name: '仅修改本次日期' });
    await expect(justOnce).toHaveCount(0);
    await planDate.fill('2032-12-31');
    await planDate.press('Enter');
    await expect(justOnce).toHaveCount(0);
    await planDate.fill('2032-12-30');
    await planDate.press('Enter');
    await repeat.click();
    await expect(planner.getByRole('option', { name: '每周（周四）' })).toBeVisible();
    await expect(planner.getByRole('option', { name: '每年（12月30日）' })).toBeVisible();
    await planner.getByRole('option', { name: '每月（30日）' }).click();
    await expect(interval).toHaveCount(0);
    await expect(planner.getByRole('status')).toContainText('2033-01-30');
    await repeat.hover();
    await planner.locator('.mar-ui-select__clear').click();
    await expect(planDate).toHaveValue('2032-12-30');
    await expect(planner.locator('.mar-ui-select__clear')).toHaveCount(0);
    await expect(repeat).toHaveText('不重复');
    await planDate.fill((await localMinute()).slice(0, 10));
    await planDate.press('Enter');
    const picker = planner.locator('.mar-ui-date-picker');
    await picker.locator('.mar-ui-field-action').first().click();
    const date = (await localMinute()).slice(0, 10);
    const otherDate = date.slice(0, 8) + (date.endsWith('01') ? '02' : '01');
    await picker.locator(`[data-day="${otherDate}"]`).click();
    await expect(picker.locator('input').first()).toHaveValue(otherDate);
    await picker.locator(`[data-day="${date}"]`).click();
    await picker.locator('.mar-ui-date-picker__footer button').click();
    await expect(planner).toBeVisible();
    await f.locator('.date-panel > .primary').filter({ hasText: '确定' }).click();
    await quickInput.fill('快速添加');
    await quickInput.press('Enter');
    const created = f.locator('article').filter({ hasText: '快速添加' });
    await expect(created).toBeVisible();
    await expect(created.locator('.meta')).toContainText('今日');
    await expect(created.locator('.meta')).not.toContainText(/\d{2}:\d{2}/);
    await expect(f.locator('output')).toHaveText('已同步');
    const observeCompletion = async (row: typeof created) =>
      row.evaluate((el) => {
        const list = el.closest('.entries') as HTMLElement;
        list.dataset.completion = 'waiting';
        const observer = new MutationObserver(() => {
          if (!el.isConnected) return observer.disconnect();
          if (el.querySelector('.box .mar-icon')) list.dataset.completion = 'checked';
          if (el.inert && el.getAnimations().length) list.dataset.completion = 'leaving';
        });
        observer.observe(list, { subtree: true, childList: true, attributeFilter: ['inert'] });
      });
    await observeCompletion(created);
    await created.locator('.box').click();
    await expect(created).toHaveCount(0);
    await expect(f.locator('.entries')).toHaveAttribute('data-completion', 'leaving');
    const completedToggle = f
      .locator('.entries .subhead button')
      .filter({ hasText: '已完成' })
      .first();
    await expect(completedToggle.locator('small')).toHaveText('2');
    const toggleBounds = await completedToggle.boundingBox();
    const rightEdge = await completedToggle.evaluate((button) => {
      const row = button.parentElement!.getBoundingClientRect();
      const rect = button.getBoundingClientRect();
      return { x: row.right - rect.left - 8, y: rect.height / 2 };
    });
    await completedToggle.hover({ position: rightEdge });
    await expect(completedToggle).not.toHaveCSS('background-color', transparent);
    await expect(completedToggle).toHaveCSS('padding-left', '8px');
    await expect(completedToggle).toHaveCSS('padding-right', '8px');
    expect(await completedToggle.boundingBox()).toEqual(toggleBounds);
    if (process.env['MAR_NOTES_SHOTS'])
      await completedToggle.screenshot({
        path: process.env['MAR_NOTES_SHOTS'] + '/completed-hover.png'
      });
    await completedToggle.click({ position: rightEdge });
    await expect(created).toHaveClass(/done/);
    await expect(completedToggle.locator('small')).toHaveText('2');
    await f.getByRole('button', { name: '导出已完成记录' }).click();
    await f.getByRole('button', { name: '生成 JSON' }).click();
    await expect(f.locator('.history textarea')).toHaveValue(/快速添加/);
    if (process.env['MAR_NOTES_SHOTS'])
      await capture.screenshot({ path: process.env['MAR_NOTES_SHOTS'] + '/history.png' });
    const closeHistory = f.locator('.history').getByRole('button', { name: '关闭', exact: true });
    await closeHistory.hover();
    await expect(tip).toBeVisible();
    await capture.keyboard.press('Escape');
    await expect(tip).toBeHidden();
    await expect(f.locator('.history textarea')).toBeVisible();
    await expect(f.locator('.history textarea')).toHaveValue(/快速添加/);
    await closeHistory.click();
    await created.locator('.box').click();
    await expect(created).not.toHaveClass(/done/);
    await created.click({ button: 'right' });
    await f.locator('.popup').getByText('删除', { exact: true }).click();
    await f.getByRole('dialog').getByRole('button', { name: '确定', exact: true }).click();
    await f.locator('.trash').click();
    await expect(created).toBeVisible();
    await created.locator('.summary').click();
    await f.getByText('恢复', { exact: true }).first().click();
    await expect(f.locator('.title')).toHaveValue('快速添加');
    await capture.reload();
    await expect(f.locator('.title')).toHaveValue('快速添加');
    await f.locator('nav .navrow').nth(2).click();
    await expect(f.locator('.summary').filter({ hasText: 'renamed' })).toBeVisible();
    await f.locator('.summary').filter({ hasText: 'renamed' }).click();
    await expect(f.locator('.ProseMirror')).toHaveText('from mobile');
    await f.locator('.tools').getByRole('button', { name: 'Markdown 源码', exact: true }).click();
    const text = f.locator('#source');
    await text.fill('文'.repeat(10000));
    await expect(f.locator('footer small')).toHaveText('10000/10000');
    await expect(f.locator('output')).toHaveText('已同步');
    await text.fill('文'.repeat(10001));
    expect((await text.inputValue()).length).toBe(10000);
    await f.locator('.tools').getByRole('button', { name: 'Markdown 源码', exact: true }).click();
    const rich = f.locator('.ProseMirror');
    await expect(rich).toBeEditable();
    await rich.fill('字'.repeat(10001));
    await expect.poll(async () => (await rich.textContent())?.length).toBe(10000);
    await capture.reload();
    await expect(f.locator('article').first()).toBeVisible();
    await f.locator('nav .navrow').nth(1).click();
    await expect(f.locator('.ProseMirror')).toBeVisible();
    await f.locator('nav .navrow').filter({ hasText: '产品设计' }).click({ button: 'right' });
    await f.getByText('移动到分组', { exact: true }).click();
    await f.locator('.popup').getByText('个人', { exact: true }).click();
    await expect(f.locator('.popup')).toBeHidden();
    await f.locator('nav .navrow').first().click();
    const repeating = f.locator('article').filter({ hasText: '每周产品例会' });
    await repeating.locator('.summary').click();
    await detailDate.click();
    await expect(justOnce).toHaveCount(0);
    await planDate.fill('2032-12-30');
    await planDate.press('Enter');
    await justOnce.check();
    await expect(repeat).toHaveCount(0);
    const regularDay = new Date((await localMinute()).slice(0, 10) + 'T12:00').getDay();
    const following = new Date('2032-12-30T12:00Z');
    following.setUTCDate(
      following.getUTCDate() + ((regularDay - following.getUTCDay() + 7) % 7 || 7)
    );
    await expect(planner.getByRole('status')).toContainText(following.toISOString().slice(0, 10));
    await planDate.fill((await localMinute()).slice(0, 10));
    await planDate.press('Enter');
    await expect(justOnce).toHaveCount(0);
    await planDate.fill('2032-12-31');
    await planDate.press('Enter');
    await expect(justOnce).not.toBeChecked();
    await expect(repeat).toBeVisible();
    await capture.keyboard.press('Escape');
    await expect(f.locator('.popup')).toBeHidden();
    await detailDate.click();
    await clearPlanDate();
    await planSave.click();
    await f.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
    await expect(detailDate).toContainText((await localMinute()).slice(0, 10));
    const rowDate = repeating.locator('.row-date');
    await expect(rowDate).toHaveCSS('font-variant-numeric', 'tabular-nums');
    expect(
      await rowDate.evaluate((el) => {
        const mid = (node: Element) => {
          const r = node.getBoundingClientRect();
          return r.top + r.height / 2;
        };
        return Math.abs(mid(el.querySelector('.mar-icon')!) - mid(el.querySelector('span')!));
      })
    ).toBeLessThan(1);
    await repeating.locator('.box').click();
    await expect(repeating).toHaveCount(0);
    await f.locator('.subhead button').filter({ hasText: '已完成' }).first().click();
    await expect(repeating).toHaveClass(/done/);
    await repeating.locator('.summary').click();
    await f.locator('.title').fill('每周产品例会 · 已核对');
    await expect(f.locator('output')).toHaveText('已同步');
    await repeating.locator('.box').click();
    await expect(repeating).not.toHaveClass(/done/);
    await expect(repeating).toContainText('已核对');
    await repeating.click({ button: 'right' });
    await f.locator('.popup').getByText('跳过本次').click();
    await expect(repeating).toHaveCount(0);
    await f.locator('nav .navrow').filter({ hasText: '会议记录' }).click();
    await expect(repeating).toHaveCount(1);
    await expect(repeating).not.toHaveClass(/done/);
    await f.locator('nav .navrow').filter({ hasText: '会议记录' }).click({ button: 'right' });
    await f.locator('.popup').getByText('删除清单').click();
    await f.getByRole('dialog').getByRole('button', { name: '确定', exact: true }).click();
    await expect(f.locator('nav .navrow').filter({ hasText: '会议记录' })).toHaveCount(0);
    await expect(repeating).toHaveCount(1);
    await repeating.locator('.summary').click();
    await expect(f.locator('.ProseMirror')).toHaveText('回顾进展，确认下周安排');
    await f.locator('nav .navrow').nth(2).click();
    await f.locator('main').evaluate(async () => {
      const store = (window as MiniAppFrame).mar.app.store;
      const ops = Array.from({ length: 30 }, (_, i) => ({
        op: 'set',
        key: 'notes/entry' + i,
        value: { title: 'Batch ' + i, body: 'body ' + i },
        ifRevision: 0,
        fields: ['title']
      }));
      const { encodeNote } = await import('./notebook-index.js' as string);
      await store.batch(ops.map(encodeNote));
    });
    await expect(f.locator('.summary').filter({ hasText: 'Batch ' })).toHaveCount(30);
    await capture.reload();
    await f.locator('.summary').filter({ hasText: 'Batch 29' }).click();
    await expect(f.locator('.ProseMirror')).toHaveText('body 29');
    const query = f.locator('input[type=search]');
    const entries = f.locator('.entries');
    await entries.evaluate((el) => (el.scrollTop = 120));
    const beforeSearch = await entries.evaluate((el) => el.scrollTop);
    expect(beforeSearch).toBeGreaterThan(0);
    const linkedRow = f.locator('.summary').filter({ hasText: '检查发布说明' });
    await query.fill('核对 更新内容');
    await expect(linkedRow).toBeVisible();
    await linkedRow.click();
    await expect(f.locator('.title')).toHaveValue('检查发布说明');
    await expect(linkedRow.locator('small')).toHaveText(
      '1.。 .plan/my_file.md 核对 更新内容 和 步骤'
    );
    await query.fill('检查发布说明');
    await expect(linkedRow).toBeVisible();
    await query.fill('');
    await expect(f.locator('.title')).toHaveValue('Batch 29');
    await expect.poll(() => entries.evaluate((el) => el.scrollTop)).toBe(beforeSearch);
    await query.fill('body 11');
    await expect(f.getByText('搜索全部正文', { exact: true })).toBeVisible();
    await f.getByText('搜索全部正文', { exact: true }).click();
    await expect(f.locator('.summary').filter({ hasText: 'Batch 11' })).toHaveCount(1);
    await query.fill('');
    const other = f.locator('article').filter({ hasText: 'Batch 11' });
    for (const [level, label] of [
      [3, '高'],
      [2, '中'],
      [1, '低'],
      [0, '无']
    ] as const) {
      await other.click({ button: 'right' });
      await f.locator('.choices').getByRole('button', { name: label, exact: true }).click();
      await expect(other).toHaveClass(new RegExp('p' + level));
      await expect(f.locator('.title')).toHaveValue('Batch 29');
      await expect(f.locator('output')).toHaveText('已同步');
    }
    await other.click({ button: 'right' });
    await f.getByText('下周一', { exact: true }).click();
    await expect(f.locator('output')).toHaveText('已同步');
    await other.locator('.summary').click();
    await expect(f.locator('.ProseMirror')).toHaveText('body 11');
    const titleInput = f.locator('.title');
    await titleInput.dispatchEvent('compositionstart');
    await titleInput.fill('输入法组合');
    await expect(f.locator('output')).toHaveText('待同步');
    await titleInput.dispatchEvent('compositionend');
    await expect(f.locator('output')).toHaveText('已同步');
    await capture.reload();
    await expect(f.locator('.title')).toHaveValue('输入法组合');
    const focused = f.locator('.summary').filter({ hasText: '输入法组合' });
    const rank = () =>
      focused.evaluate((el) =>
        Array.from(el.closest('.entries')!.querySelectorAll('.summary')).indexOf(el)
      );
    const originalRank = await rank();
    expect(originalRank).toBeGreaterThan(0);
    await focused.press('Alt+ArrowUp');
    await expect.poll(rank).toBe(originalRank - 1);
    await expect(f.locator('output')).toHaveText('已同步');
    await capture.reload();
    await expect.poll(rank).toBe(originalRank - 1);
    // Keep the drag active long enough to check the insertion edge before dropping.
    const sourceRow = f.locator('article').filter({ hasText: '输入法组合' });
    const destRow = f.locator('.entries article').nth(originalRank);
    await sourceRow.scrollIntoViewIfNeeded();
    await destRow.scrollIntoViewIfNeeded();
    const startBox = (await sourceRow.boundingBox())!;
    const destBox = (await destRow.boundingBox())!;
    const x = startBox.x + startBox.width / 2;
    await capture.mouse.move(x, startBox.y + startBox.height / 2);
    await capture.mouse.down();
    await capture.mouse.move(x, destBox.y + destBox.height * 0.8, { steps: 10 });
    await expect(destRow).toHaveAttribute('data-insert', 'after');
    expect(await destRow.evaluate((el) => getComputedStyle(el, '::after').height)).toBe('2px');
    await capture.mouse.up();
    await expect(f.locator('[data-insert]')).toHaveCount(0);
    await expect.poll(rank).toBe(originalRank);
    await expect(f.locator('output')).toHaveText('已同步');
    const inboxRow = f.locator('nav .navrow').nth(2);
    await inboxRow.click({ button: 'right' });
    await f.locator('.popup').getByText('默认新建任务').click();
    await expect(quickInput).toHaveAttribute('placeholder', '添加任务');
    await quickInput.fill('默认任务');
    await quickInput.press('Enter');
    await expect(quickInput).toBeFocused();
    await expect(
      f.locator('article').filter({ hasText: '默认任务' }).locator('.box')
    ).toBeVisible();
    await f.locator('.quick button').first().click();
    await expect(quickInput).toHaveAttribute('placeholder', '添加笔记');
    await quickInput.fill('单次笔记');
    await quickInput.press('Enter');
    await expect(f.locator('article').filter({ hasText: '单次笔记' }).locator('.box')).toHaveCount(
      0
    );
    await expect(quickInput).toHaveAttribute('placeholder', '添加任务');
    await expect(f.locator('output')).toHaveText('已同步');
    await capture.setViewportSize({ width: 390, height: 844 });
    await f.locator('section.detail .back').click();
    await f.locator('.middle header button').first().click();
    await query.fill('单次笔记');
    await query.press('Enter');
    await expect(trigger).toBeFocused();
    await expect(f.locator('nav')).toBeHidden();
    await expect(f.locator('.summary').filter({ hasText: '单次笔记' })).toBeVisible();
    await expect(f.locator('main')).toHaveCSS('width', '390px');
    await f.locator('.summary').filter({ hasText: '单次笔记' }).click();
    await f.locator('section.detail .back').click();
    await f.locator('.middle header button').last().click();
    await expect(quickInput).toBeVisible();
    await quickInput.fill('还没输入完的任务');
    const navButton = f.locator('.middle header button').first();
    await navButton.click();
    await f.locator('nav .navrow').first().click();
    await expect(quickInput).toHaveValue('');
    await navButton.click();
    await inboxRow.click();
    await expect(quickInput).toHaveValue('还没输入完的任务');
    await quickInput.press('Enter');
    await f.locator('.summary').filter({ hasText: '单次笔记' }).click();
    const detailsMore = f.locator('#more');
    const sheet = f.locator('.popup');
    await sheet.evaluate((el) =>
      el.addEventListener('transitionrun', (event) => {
        if (event.target === el && (event as TransitionEvent).propertyName === 'translate') {
          el.setAttribute('data-motion', el.matches(':popover-open') ? 'opening' : 'closing');
        }
      })
    );
    await detailsMore.press('Enter');
    await expect(f.locator('.popup button:focus')).toHaveCount(1);
    await expect(sheet).toHaveAttribute('data-motion', 'opening');
    await sheet.evaluate((el) =>
      Promise.all(el.getAnimations().map((a) => a.finished)).then(() => {})
    );
    await capture.keyboard.press('Escape');
    await expect(detailsMore).toBeFocused();
    await expect(sheet).toHaveAttribute('data-motion', 'closing');
    await expect(sheet).toBeHidden();
    // Pointer activation can leave keyboard focus on the trigger outside the popover.
    await detailsMore.click();
    await expect(sheet).toBeVisible();
    await capture.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(motion).toHaveClass(/detail/);
    await expect(detailsMore).toBeFocused();
    await detailsMore.click();
    await f.locator('.popup').getByText('移动到清单').click();
    await f.locator('.popup').getByText('阅读清单').click();
    await expect(f.locator('.title')).toBeVisible();
    await expect(f.locator('.title')).toHaveValue('单次笔记');
    await f.locator('section.detail .back').click();
    await expect(f.locator('.middle header b')).toHaveText('阅读清单');
    await expect(f.locator('article.active .summary')).toContainText('单次笔记');
    await capture.setViewportSize({ width: 1360, height: 840 });
    await inboxRow.click();
    await quickInput.fill('立即完成');
    await quickInput.press('Enter');
    const immediate = f.locator('article').filter({ hasText: '立即完成' });
    await capture.emulateMedia({ reducedMotion: 'reduce' });
    await observeCompletion(immediate);
    await immediate.locator('.box').click();
    await expect(immediate).toHaveCount(0);
    await expect(f.locator('.entries')).toHaveAttribute('data-completion', 'checked');
    await capture.emulateMedia({ reducedMotion: 'no-preference' });
    await f.locator('.subhead button').filter({ hasText: '已完成' }).first().click();
    await expect(immediate).toHaveClass(/done/);
    await immediate.locator('.box').click();
    await expect(immediate).not.toHaveClass(/done/);
    await immediate.locator('.summary').click();
    await f.locator('.ProseMirror').fill('刚刚输入的正文');
    await detailsMore.click();
    await f.locator('.popup').getByText('删除', { exact: true }).click();
    await expect(f.getByRole('dialog').locator('.mar-ui-dialog__body')).toHaveText(
      '移入回收站，30 天内可以恢复。'
    );
    await f.getByRole('dialog').getByRole('button', { name: '确定', exact: true }).click();
    await expect(immediate).toHaveCount(0);
    await f.locator('.trash').click();
    await immediate.locator('.summary').click();
    await expect(f.locator('#source')).toHaveValue(/刚刚输入的正文/);
    await f.getByText('恢复', { exact: true }).first().click();
    await expect(f.locator('.ProseMirror')).toHaveText('刚刚输入的正文');
    // Both calendar streams fit in one server page, but not in one rendered section.
    await f.locator('main').evaluate(async () => {
      const { store } = (window as MiniAppFrame).mar.app;
      const { encodeNote } = await import('./notebook-index.js' as string);
      const now = new Date();
      const date = [
        now.getFullYear(),
        String(now.getMonth() + 1).padStart(2, '0'),
        String(now.getDate()).padStart(2, '0')
      ].join('-');
      for (const task of [false, true]) {
        await store.batch(
          Array.from({ length: 30 }, (_, i) =>
            encodeNote({
              op: 'set',
              key: `notes/mixed-${task}-${i}`,
              ifRevision: 0,
              value: { title: `Mixed ${task} ${i}`, body: '', date, task, priority: 3, pin: true }
            })
          )
        );
      }
    });
    await f.locator('nav .navrow').first().click();
    const mixed = f.locator('.summary').filter({ hasText: 'Mixed ' });
    await expect(mixed).toHaveCount(50);
    const more = f.getByRole('button', { name: '加载更多', exact: true });
    await expect(more).toBeVisible();
    await entries.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect(mixed).toHaveCount(60);
    await expect(more).toHaveCount(0);
    await f.getByRole('button', { name: '新建清单' }).click();
    const nameField = f.getByRole('textbox', { name: '清单名称' });
    await nameField.fill(' 新清单 ');
    await nameField.press('Enter');
    await expect(f.locator('.middle header b')).toHaveText('新清单');
    await f.locator('nav .navrow').filter({ hasText: '新清单' }).click({ button: 'right' });
    await f.locator('.popup').getByText('重命名').click();
    await expect(nameField).toHaveValue('新清单');
    await expect(nameField).toBeFocused();
    await expect(nameField).toHaveCSS('outline-style', 'none');
    await f.locator('[data-mar-dialog-panel]:visible').evaluate(async (el) => {
      await Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished));
    });
    if (process.env['MAR_NOTES_SHOTS'])
      await capture.screenshot({ path: process.env['MAR_NOTES_SHOTS'] + '/rename.png' });
    await nameField.fill('已改名');
    await f.getByRole('dialog').getByRole('button', { name: '确定' }).click();
    await expect(f.locator('.middle header b')).toHaveText('已改名');
    const selectedList = f.locator('nav .navrow.active');
    const selectedBackground = await selectedList.evaluate(
      (el) => getComputedStyle(el).backgroundColor
    );
    await selectedList.locator('.name').hover();
    await expect(selectedList).toHaveCSS('background-color', selectedBackground);
    await expect(selectedList.locator('.name')).toHaveCSS('background-color', transparent);
    await checkNotesToast(capture);
    await capture.close();
  }
});
