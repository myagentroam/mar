import { mockSiteShell } from './support/workspace-html-site.js';
import { downloadTest } from './support/file-download-test.js';
import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { NodeStreamMux } from '../../packages/protocol/src/node-stream-mux.js';
import { encodeNodeRelayHandshake } from '../../packages/protocol/src/node-stream-wire.js';
import { startCustomThemeFixture } from './support/custom-theme-vite.js';
import { onePixelPreview } from './support/file-preview-media.js';
import type { Route } from '@playwright/test';
import { mockWorkspaceFileRelay } from './support/mock-workspace-file-relay.js';

// @test-covers packages/web-core/src/view/workspace/StandaloneFilePreviewPage.vue
// @test-covers packages/web-core/src/view/workspace/HtmlPreviewBrowser.vue
// @test-covers packages/mar-ui/styles/code-syntax-theme.css

let fixture: Awaited<ReturnType<typeof startCustomThemeFixture>>;
test.beforeAll(async () => {
  fixture = await startCustomThemeFixture('test/e2e/support/standalone-preview.html');
});
test.afterAll(async () => {
  await fixture?.close();
});

async function mockWorkspaceFileStream(
  page: Page,
  path: string,
  bytes: Buffer,
  ready?: Promise<void>
) {
  let oldBodyRequests = 0;
  await page.route(/\/api\/workspaces\/workspace\/files\/(read|content)\?/u, (route) => {
    oldBodyRequests++;
    return route.abort();
  });
  const snapshot = await mockWorkspaceFileRelay(page, 'node', 'workspace', async (requestPath) => {
    expect(requestPath).toBe(path);
    await ready;
    return bytes;
  });
  return () => ({ ...snapshot(), oldBodyRequests });
}

for (const mode of ['editor', 'Markdown source', 'Markdown']) {
  const markdown = mode === 'Markdown';
  test(`Standalone ${mode} preserves the reading position on reload`, async ({ page }) => {
    if (mode === 'Markdown source')
      await page.addInitScript(() => {
        if (!sessionStorage.getItem('mar:file-position'))
          sessionStorage.setItem('mar:file-position', '{');
      });
    const path = mode === 'editor' ? 'long.ts' : 'long.md';
    await mockWorkspaceFileStream(page, path, Buffer.from('Long document line.\n\n'.repeat(500)));
    await page.goto(
      fixture.url +
        'standalone-preview.html?standaloneFile=1&nodeId=node&workspaceId=workspace&path=' +
        path +
        (markdown ? '&markdownPreview=1' : '')
    );
    const viewport = page.locator(markdown ? '.standalone-file-preview' : '.cm-scroller');
    await expect
      .poll(() => viewport.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(1400);
    await viewport.evaluate((el) => (el.scrollTop = 1200));
    if (!markdown) {
      const old = await viewport.elementHandle();
      await page
        .getByRole('button', { name: /^(Reload|重新加载|Reload file)$/ })
        .first()
        .click({ timeout: 2500 });
      await expect.poll(() => old!.evaluate((el) => el.isConnected)).toBe(false);
      await expect
        .poll(() => viewport.evaluate((el) => el.scrollTop), { timeout: 2500 })
        .toBe(1200);
    }
    if (markdown) {
      await page.reload();
      await expect
        .poll(() => viewport.evaluate((el) => el.scrollTop), { timeout: 3000 })
        .toBe(1200);
      const ticket = '**/api/workspaces/workspace/file-stream-ticket';
      const deny = (route: Route) => route.fulfill({ status: 403 });
      await page.route(ticket, deny);
      await page.reload();
      await expect(page.locator('.standalone-error')).toBeVisible({ timeout: 3000 });
      await page.unroute(ticket, deny);
    }
    await page.reload();
    await expect.poll(() => viewport.evaluate((el) => el.scrollTop), { timeout: 3000 }).toBe(1200);
  });
}

for (const outcome of ['loaded', 'failed', 'scrolled', 'reloaded', 'scroll-reload']) {
  test(`Standalone Markdown restores around pending images: ${outcome}`, async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 680 });
    await mockWorkspaceFileStream(page, 'image.md', Buffer.from('![Chart](chart.svg)'));
    const image = {
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="2400"/>'
    };
    const path = '**/api/workspaces/workspace/files/content?**';
    await page.route(path, (route) => route.fulfill(image));
    await page.goto(
      fixture.url +
        'standalone-preview.html?standaloneFile=1&nodeId=node&workspaceId=workspace&path=image.md&markdownPreview=1'
    );
    const viewport = page.locator('.standalone-file-preview');
    const chart = viewport.locator('img');
    await expect(chart).toHaveJSProperty('naturalHeight', 2400);
    const offset = () => viewport.evaluate((el) => el.scrollTop);
    await viewport.evaluate((el) => (el.scrollTop = 1200));
    await expect.poll(offset).toBe(1200);
    let pending: Route | undefined;
    await page.route(path, (route) => {
      pending = route;
    });
    const reload = async () => {
      pending = undefined;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(() => !!pending).toBe(true);
      await expect(chart).toHaveJSProperty('complete', false);
      await viewport.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          )
      );
    };
    await reload();
    if (outcome === 'reloaded') await reload();
    if (outcome === 'scroll-reload') {
      pending = undefined;
      await viewport.evaluate((el) => {
        el.scrollTop = 160;
        location.reload();
      });
      await expect.poll(() => !!pending).toBe(true);
    }
    if (outcome === 'scrolled') {
      await viewport.evaluate((el) => (el.scrollTop = 160));
      await expect.poll(offset).toBe(160);
    }
    if (outcome === 'failed') await pending!.abort();
    else await pending!.fulfill(image);
    await expect(chart).toHaveJSProperty('complete', true);
    const expected =
      outcome === 'scrolled' || outcome === 'scroll-reload'
        ? 160
        : outcome === 'failed'
          ? await viewport.evaluate((el) => el.scrollHeight - el.clientHeight)
          : 1200;
    await expect.poll(offset, { timeout: 2000 }).toBe(expected);
  });
}

test('Standalone Workspace reads a replaced text file independently of its probe', async ({
  page
}) => {
  let reads = 0;
  const snapshot = await mockWorkspaceFileRelay(page, 'node', 'workspace', () =>
    ++reads <= 2 ? Buffer.alloc(8192, 65) : Buffer.from('new content')
  );
  await page.goto(
    `${fixture.url}standalone-preview.html?standaloneFile=1&nodeId=node&workspaceId=workspace&path=file.txt&write=1`
  );
  await expect(page.locator('.cm-content')).toHaveText('new content');
  expect(snapshot().descriptors.map((d) => d.range)).toEqual([
    { offset: 0, length: 4096 },
    { offset: 0, length: 11 }
  ]);
});

downloadTest(
  'Standalone Workspace image uses only HTTP until the user downloads it',
  async ({ page }) => {
    const bytes = onePixelPreview.body;
    const snapshot = await mockWorkspaceFileStream(page, 'picture.png', bytes);
    let workbenchSockets = 0;
    await page.routeWebSocket('**/api/workbench/live', () => {
      workbenchSockets++;
    });
    const previews: URLSearchParams[] = [];
    await page.route('**/api/workspaces/workspace/files/content?**', (route) => {
      previews.push(new URL(route.request().url()).searchParams);
      return route.fulfill(onePixelPreview);
    });
    await page.goto(
      `${fixture.url}standalone-preview.html?standaloneFile=1&nodeId=node&workspaceId=workspace&path=picture.png`
    );
    const image = page.locator('img.file-binary-preview[src^="blob:"]');
    await expect(image).toBeVisible();
    await expect
      .poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth))
      .toBe(1);
    expect(
      await image.evaluate(async (node: HTMLImageElement) =>
        (await fetch(node.src)).headers.get('content-type')
      )
    ).toBe('image/png');
    expect(previews.map((params) => Object.fromEntries(params))).toEqual([
      {
        nodeId: 'node',
        path: 'picture.png',
        maxWidth: '2560',
        maxHeight: '2560',
        ts: expect.stringMatching(/^\d+$/u)
      }
    ]);
    expect(snapshot()).toMatchObject({ carriers: 0, descriptors: [] });
    expect(workbenchSockets).toBe(0);

    const downloadEvent = page.waitForEvent('download');
    await page.getByRole('button', { name: /^(Download file|下载文件)$/iu }).click();
    const download = await downloadEvent;
    expect(previews).toHaveLength(1);
    expect(download.suggestedFilename()).toBe('picture.png');
    expect(await readFile(await download.path())).toEqual(bytes);
    expect(snapshot()).toMatchObject({
      carriers: 1,
      descriptors: [{ resource: { path: 'picture.png' } }],
      oldBodyRequests: 0
    });
  }
);

test('Standalone file keeps its title and close action through a failed read and retry', async ({
  page
}) => {
  const snapshot = await mockWorkspaceFileStream(page, 'notes/file.txt', Buffer.from('Recovered'));
  await page.route(
    '**/api/workspaces/workspace/file-stream-ticket',
    (route) => route.fulfill({ status: 503, json: { code: 'NODE_UNAVAILABLE' } }),
    { times: 1 }
  );
  await page.goto(
    `${fixture.url}standalone-preview.html?standaloneFile=1&nodeId=node&workspaceId=workspace&path=notes/file.txt`
  );
  await expect(page.locator('.file-preview-state [role=status]')).toBeVisible();
  const header = page.locator('.file-preview-header h2');
  await expect(header).toHaveText('file.txt');
  await expect(page.getByRole('tablist')).toHaveCount(0);
  await expect(page.locator('.workspace-file-window-close')).toBeVisible();
  await page.getByRole('button', { name: /^(Retry|重试)$/ }).click();
  await expect(page.locator('.cm-content')).toHaveText('Recovered');
  await expect(header).toHaveText('file.txt');
  expect(snapshot().oldBodyRequests).toBe(0);
});

test('Standalone Workspace surfaces a stream grant failure without retrying the HTTP body', async ({
  page
}) => {
  const snapshot = await mockWorkspaceFileStream(
    page,
    'guide.md',
    Buffer.from('# Not authorized\n')
  );
  await page.route('**/api/workspaces/workspace/file-stream-ticket', (route) =>
    route.fulfill({ status: 403, json: { code: 'RESOURCE_DENIED' } })
  );
  await page.goto(
    `${fixture.url}standalone-preview.html?markdownPreview=1&nodeId=node&workspaceId=workspace&path=guide.md`
  );
  await expect(page.locator('.standalone-error')).toBeVisible();
  expect(snapshot()).toMatchObject({ carriers: 1, oldBodyRequests: 0 });
});

test('Standalone Hosted image keeps the logical path when switching to the original', async ({
  page
}) => {
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ json: { authenticated: true, userId: 1 } })
  );
  const releases = ['theme.css', 'script.js'].map((entry, index) => ({
    entry,
    appId: 'app' + index,
    snapshotId: 'release',
    releaseGeneration: 1
  }));
  await page.addInitScript(
    (items) => localStorage.setItem('mar.extensions.1', JSON.stringify(items)),
    releases
  );
  await page.route('**/api/experimental/apps', (route) =>
    route.fulfill({
      json: {
        items: releases.map((r) => ({
          ...r,
          publishedSnapshotId: r.snapshotId,
          published: { extension: { entry: r.entry } }
        }))
      }
    })
  );
  const loads: string[] = [];
  let release!: () => void;
  const stylesheet = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/experimental/apps/*/extensions/**', async (route) => {
    loads.push(new URL(route.request().url()).pathname);
    await stylesheet;
    return route.fulfill({ contentType: 'text/css', body: ':root { --file-theme-test: active; }' });
  });
  const path = '/tmp/chart #1+.png';
  await page.route('**/api/nodes/node/conversations/conversation/files/metadata?*', (route) =>
    route.fulfill({
      json: {
        id: 'picture',
        conversationId: 'conversation',
        logicalPath: path,
        category: 'FILE',
        relativePath: 'chart #1+.png',
        displayName: 'chart #1+.png',
        mimeType: 'image/png',
        size: 128,
        createdAt: 1,
        updatedAt: 2
      }
    })
  );
  const requests: string[] = [];
  await page.route('**/api/nodes/node/conversations/conversation/files/content?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get('path')).toBe(path);
    query.delete('path');
    expect(query.get('ts')).toMatch(/^\d+$/u);
    query.delete('ts');
    requests.push(query.toString());
    const preview = query.has('maxWidth');
    return route.fulfill({
      contentType: 'image/svg+xml',
      headers: { 'x-mar-image-resized': preview ? '1' : '0' },
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${preview ? 24 : 48}" height="24"/>`
    });
  });
  const params = new URLSearchParams({
    standaloneFile: '1',
    source: 'conversation',
    nodeId: 'node',
    workspaceId: 'conversation',
    conversationId: 'conversation',
    logicalPath: path,
    path
  });
  await page.goto(`${fixture.url}standalone-preview.html?${params}`, {
    waitUntil: 'domcontentloaded'
  });
  await expect.poll(() => loads.length).toBe(1);
  await expect(page.locator('html')).toHaveAttribute('data-mar-palette', 'pending');
  release();
  await expect(page.locator('html')).toHaveAttribute('data-mar-palette', 'ready');
  const image = page.locator('img.file-binary-preview');
  await expect(image).toHaveJSProperty('naturalWidth', 24);
  const palette = () =>
    page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--file-theme-test').trim()
    );
  await expect.poll(palette).toBe('active');
  expect(loads).toEqual(['/api/experimental/apps/app0/extensions/1/release/published/theme.css']);
  await page.evaluate(() => {
    localStorage.removeItem('mar.extensions.1');
    window.dispatchEvent(new StorageEvent('storage', { key: 'mar.extensions.1' }));
  });
  await expect.poll(palette).toBe('');

  await expect(page.locator('.mar-file-preview-eyebrow')).toContainText('128');
  const original = page.getByRole('button', { name: /View original|查看原图/u });
  await original.click();
  await expect(original).toHaveCount(0);
  await expect(image).toHaveJSProperty('naturalWidth', 48);
  expect(requests).toEqual(['maxWidth=2560&maxHeight=2560', '']);
});

for (const category of ['UPLOAD', 'ATTACHMENT', 'FILE'] as const)
  downloadTest(
    category === 'FILE'
      ? 'Standalone conversation HTML from the file list opens the saved site in a browser'
      : category === 'ATTACHMENT'
        ? 'Standalone conversation HTML attachment stays in the file window'
        : 'Standalone Hosted preview and download share a Relay without HTTP file bodies',
    async ({ page }) => {
      const html = category !== 'UPLOAD';
      await page.addInitScript(() => sessionStorage.setItem('mar.user.csrf-token', 'fixture-csrf'));
      await page.route('**/api/auth/me', (route) =>
        route.fulfill({ json: { authenticated: true, userId: 1 } })
      );
      const name = html ? 'note.html' : 'file.txt';
      const bytes = Buffer.from('Hosted snapshot z\u00e9ro\n');
      const previous = Buffer.alloc(8192, 65);
      const filePath = '**/api/nodes/node/conversations/conversation/files/file';
      const descriptors: Array<{ range?: { offset: number; length: number } }> = [];
      let carriers = 0;
      let oldRequests = 0;
      await page.route(`${filePath}/content**`, (route) => {
        oldRequests++;
        return route.abort();
      });
      await page.route(`${filePath}/metadata`, (route) =>
        route.fulfill({
          json: {
            id: 'file',
            conversationId: 'conversation',
            category,
            relativePath: name,
            displayName: name,
            mimeType: html ? 'text/html' : 'text/plain',
            size: descriptors.length === 0 ? previous.length : bytes.length,
            source: 'USER',
            createdAt: 1,
            updatedAt: 2
          }
        })
      );
      await page.route(`${filePath}/stream-ticket`, (route) => {
        const descriptor = route.request().postDataJSON() as {
          range?: { offset: number; length: number };
        };
        expect(descriptor).not.toHaveProperty('revision');
        descriptors.push(descriptor);
        return route.fulfill({ json: { ticket: String(descriptors.length - 1) } });
      });
      await page.routeWebSocket(/\/api\/relay\/node\?conversationId=conversation$/u, (socket) => {
        carriers++;
        const mux = new NodeStreamMux({
          maxStreams: 2,
          async send(frame) {
            socket.send(Buffer.from(frame));
          },
          async accept({ kind, grant }) {
            const descriptor = descriptors[Number(grant)];
            if (kind !== 'conversation-file-download' || descriptor === undefined) return undefined;
            return async (stream) => {
              const { offset, length } = descriptor.range ?? {
                offset: 0,
                length: bytes.byteLength
              };
              const current = grant === '0' ? previous : bytes;
              await stream.write(current.subarray(offset, offset + length));
              await stream.endWrite();
              for await (const chunk of stream)
                throw new Error(`Unexpected reverse DATA (${chunk.byteLength} bytes)`);
            };
          }
        });
        socket.onMessage((message) => mux.receive(message));
        socket.onClose(() => mux.disconnect());
        socket.send(Buffer.from(encodeNodeRelayHandshake({ type: 'RELAY_READY' })));
      });
      await page.goto(
        `${fixture.url}standalone-preview.html?standaloneFile=1&source=conversation&nodeId=node&workspaceId=conversation&conversationId=conversation&fileId=file&path=${name}&mimeType=${html ? 'text/html' : 'text/plain'}&size=${bytes.byteLength}`
      );
      await expect(page.locator('.cm-content')).toContainText('Hosted snapshot z\u00e9ro');
      if (html) {
        const site = '/api/nodes/node/conversations/conversation/html-preview/note.html';
        if (category === 'FILE') {
          await page.context().route('**' + site + '*', (route) =>
            route.fulfill({
              contentType: 'text/html',
              body: '<iframe srcdoc="<h1>Saved site</h1>"></iframe>'
            })
          );
          await page.route('**/conversations/conversation/preview-links', (route) => {
            expect(route.request().postDataJSON()).toEqual({ path: name });
            return route.fulfill({ json: { ticket: 'c'.repeat(64) } });
          });
        }
        await page
          .getByRole('button', { name: /Run HTML preview|运行 HTML 预览/ })
          .click({ timeout: 3000 });
        const external = page.getByRole('button', { name: /Open in browser|在浏览器中打开/ });
        if (category === 'FILE') {
          const opening = page.context().waitForEvent('page', { timeout: 4000 });
          await external.click({ timeout: 3000 });
          const popup = await opening;
          await expect(popup).toHaveURL(
            new URL(site + '?__mar_preview=' + 'c'.repeat(64), fixture.url).href
          );
          await popup.close();
        }
        await expect(
          page.frameLocator('.html-preview-frame').frameLocator('iframe').locator('body')
        ).toContainText(category === 'FILE' ? 'Saved site' : 'Hosted snapshot', { timeout: 3500 });
        if (category === 'ATTACHMENT') await expect(external).toHaveCount(0);
        await page.getByRole('button', { name: /Close preview|关闭预览/ }).click({ timeout: 3000 });
        await expect(page.locator('.cm-content')).toContainText('Hosted snapshot', {
          timeout: 3500
        });
        expect(oldRequests).toBe(0);
        return;
      }
      const downloadEvent = page.waitForEvent('download');
      await page.getByRole('button', { name: /^(Download file|下载文件)$/iu }).click();
      const download = await downloadEvent;
      expect(download.suggestedFilename()).toBe('file.txt');
      expect(await readFile(await download.path())).toEqual(bytes);
      expect(descriptors.map((descriptor) => descriptor.range)).toEqual([
        { offset: 0, length: 4096 },
        { offset: 0, length: bytes.byteLength },
        undefined
      ]);
      expect(carriers).toBe(1);
      expect(oldRequests).toBe(0);
    }
  );

for (const width of [1280, 390]) {
  test(`Standalone legacy source remains readable and read-only on a writable Node at ${width}px`, async ({
    page
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const bytes = Buffer.from([47, 47, 32, 0xd6, 0xd0, 0xce, 0xc4, 13, 10]);
    const snapshot = await mockWorkspaceFileStream(page, 'DisplayBoard.c', bytes);
    await page.goto(
      `${fixture.url}standalone-preview.html?standaloneFile=1&nodeId=node&workspaceId=workspace&path=DisplayBoard.c&write=1`
    );
    const preview = page.locator('.cm-content');
    await expect(preview).toContainText('// 中文');
    await expect(preview).toHaveAttribute('contenteditable', 'false');
    await expect(page.locator('.mar-file-preview-eyebrow')).toContainText('GB18030');
    await expect(page.getByRole('button', { name: /^(Edit file|编辑文件)$/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^(Save|保存)$/ })).toHaveCount(0);
    expect(snapshot()).toMatchObject({ carriers: 1, oldBodyRequests: 0 });
  });
}

for (const theme of ['daylight', 'dark', 'custom']) {
  test(`Standalone Markdown stays light under the ${theme} console theme`, async ({ page }) => {
    const content = '# Preview\n\nReadable text.\n\n```ts\nconst preview = true;\n```\n';
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    await mockWorkspaceFileStream(page, 'guide.md', Buffer.from(content), ready);
    await page.goto(
      `${fixture.url}standalone-preview.html?markdownPreview=1&nodeId=node&workspaceId=workspace&path=guide.md&theme=${theme}`
    );
    const root = page.locator('.standalone-file-preview');
    const paper = page.locator('.markdown-preview-page');
    const loading = page.locator('.file-preview-loading');
    try {
      await expect(loading).toBeVisible();
      if (theme === 'custom') {
        await page.evaluate(() => {
          for (const name of ['--mar-bg-chrome', '--mar-bg-panel', '--mar-text-secondary']) {
            document.documentElement.style.setProperty(name, '#ff00ff');
          }
        });
      }
      await expect(root).toHaveCSS('background-color', 'rgb(255, 255, 255)');
      await expect(root).not.toContainText('guide.md');
      await expect(loading).toHaveCSS('background-color', 'rgb(255, 255, 255)');
      await expect(loading).toHaveCSS('color', 'rgb(87, 96, 106)');
    } finally {
      release();
    }
    await expect(page.locator('.markdown-body')).toContainText('Readable text.');
    await expect(page.getByRole('main')).toHaveCount(1);
    await expect(page.locator('.markdown-body')).toHaveCSS('color', 'rgb(31, 35, 40)');
    await expect(root).toHaveCSS('overflow-y', 'auto');
    await expect(page.locator('.markdown-body')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(page.locator('.markdown-body > :first-child')).toHaveCSS('margin-top', '0px');
    const codeBlock = page.locator('.markdown-body pre');
    await expect(codeBlock).toHaveCSS('background-color', 'rgb(246, 248, 250)');
    await expect(codeBlock.locator('code')).toContainText('const preview = true;');
    await expect(codeBlock.locator('code')).toHaveCSS('color', 'rgb(31, 35, 40)');
    await expect(loading).toHaveCount(0);
    await expect(root).not.toContainText('guide.md');
    expect((await paper.boundingBox())?.y).toBe(0);
    await page.screenshot({ path: test.info().outputPath(`${theme}-desktop.png`) });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(root).not.toContainText('guide.md');
    expect((await paper.boundingBox())?.y).toBe(0);
    await page.screenshot({ path: test.info().outputPath(`${theme}-mobile.png`) });
  });
}

for (const locale of ['en-US', 'zh-CN']) {
  test(`Standalone HTML reports a missing file with diagnostics in ${locale}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.addInitScript((value) => localStorage.setItem('mar.locale.v2', value), locale);
    await page.route('**/workspaces/*/html-preview/**', (route) =>
      route.fulfill({
        status: 404,
        json: {
          error: {
            code: 'FILE_NOT_FOUND',
            message: 'File not found.',
            details: `Missing HTML document. ${'a'.repeat(80)}.html`,
            requestId: 'preview-request',
            upstreamRequestId: 'node-request'
          }
        }
      })
    );
    await page.goto(
      `${fixture.url}standalone-preview.html?htmlPreview=1&nodeId=node&workspaceId=workspace&path=missing.html`
    );
    const failure = page.locator('.standalone-error');
    await expect(failure).toContainText(locale === 'zh-CN' ? '文件不存在。' : 'File not found.');
    for (const fact of [
      'FILE_NOT_FOUND',
      'Missing HTML document.',
      'preview-request',
      'node-request'
    ])
      await expect(failure).toContainText(fact);
    await expect(failure).toHaveCSS('white-space', 'pre-wrap');
    await expect(failure).toHaveCSS('color', 'rgb(207, 34, 46)');
    expect(await failure.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await expect(page.locator('iframe')).toHaveCount(0);
  });
}

test('Standalone preview errors remain readable on the light surface', async ({ page }) => {
  await page.goto(`${fixture.url}standalone-preview.html?markdownPreview=1`);
  await expect(page.locator('.standalone-error')).toBeVisible();
  await expect(page.locator('.standalone-error')).toHaveCSS('color', 'rgb(207, 34, 46)');
  await expect(page.locator('.standalone-file-preview')).toHaveCSS(
    'background-color',
    'rgb(255, 255, 255)'
  );
});

test('Standalone Markdown prints complete pages without the console viewport clipping', async ({
  page
}) => {
  await mockWorkspaceFileStream(
    page,
    'guide.md',
    Buffer.from('# Print preview\n\n' + 'Long readable paragraph.\n\n'.repeat(150))
  );
  await page.goto(
    `${fixture.url}standalone-preview.html?markdownPreview=1&nodeId=node&workspaceId=workspace&path=guide.md`
  );
  const body = page.locator('.markdown-body');
  await expect(body).toContainText('Print preview');
  await page.emulateMedia({ media: 'print' });
  await expect(page.locator('#app')).toHaveCSS('overflow', 'visible');
  await expect(page.locator('#app')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(page.locator('.standalone-file-preview')).toHaveCSS('display', 'block');
  await expect(page.locator('.standalone-file-preview')).not.toContainText('guide.md');
  const geometry = await page.locator('.markdown-preview-page').evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      width: element.getBoundingClientRect().width,
      padding: parseFloat(style.paddingTop),
      height: element.getBoundingClientRect().height,
      viewport: innerHeight
    };
  });
  expect(geometry.width).toBeCloseTo((210 * 96) / 25.4, 0);
  expect(geometry.padding).toBeCloseTo((18 * 96) / 25.4, 0);
  expect(geometry.height).toBeGreaterThan(geometry.viewport);
});

test('Standalone HTML handles close shortcuts inside the sandbox without stealing nested Escape', async ({
  page
}) => {
  const bridge = await mockSiteShell(page, '/preview-keys', true);
  await page.context().route('**/preview-keys', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<script>${bridge}</script><input aria-label="Page"><dialog open><input aria-label="Nested"></dialog><script>document.addEventListener('keydown',e=>{if(e.key==='Escape')e.target.closest('dialog')?.remove()})</script>`
    })
  );
  await page.goto(fixture.url + 'standalone-preview.html');
  for (const key of ['Alt+w', 'Alt+Shift+w', 'Escape']) {
    const opened = page.waitForEvent('popup');
    await page.evaluate(() => {
      window.open('standalone-preview.html?htmlPreview=1&nodeId=n&workspaceId=w&path=index.html');
    });
    const popup = await opened;
    const inner = popup.frameLocator('iframe:not([inert])').frameLocator('iframe');
    const nested = inner.getByLabel('Nested');
    await nested.press('Escape');
    await expect(nested).toHaveCount(0);
    const closed = popup.waitForEvent('close');
    await inner
      .getByLabel('Page')
      .press(key)
      .catch((error) => {
        if (!popup.isClosed()) throw error;
      });
    await closed;
  }
});

test('Standalone conversation HTML resolves the logical path relative to its own files root', async ({
  page
}) => {
  const path = '/workspace/files/demo/one report.html';
  const query = new URLSearchParams({
    htmlPreview: '1',
    nodeId: 'node',
    source: 'conversation',
    workspaceId: 'chat',
    conversationId: 'chat',
    logicalPath: path,
    path
  });
  await page.route(
    '**/api/nodes/node/conversations/chat/html-preview/demo/one%20report.html',
    (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<iframe sandbox="allow-scripts" srcdoc="Report"></iframe>'
      })
  );
  await page.goto(`${fixture.url}standalone-preview.html?${query}`);
  await expect(
    page.frameLocator('.html-preview-frame').frameLocator('iframe').getByText('Report')
  ).toBeVisible();
});

test('Standalone HTML resolves modules and links in a separate preview origin', async ({
  page
}) => {
  const root = 'https://preview.example.test/api/html-preview/grants/' + 'a'.repeat(64) + '/files/';
  const requested: string[] = [];
  const bridge = await mockSiteShell(page, (path) => {
    requested.push(path);
    return root + path;
  });
  await page.route(root + '**', (route) => {
    const path = route.request().url().slice(root.length);
    const headers = {
      'Access-Control-Allow-Origin': path.endsWith('.html') ? new URL(fixture.url).origin : 'null'
    };
    if (path === 'assets/view.js')
      return route.fulfill({
        headers,
        contentType: 'text/javascript',
        body: "document.querySelector('h1').textContent='Loaded module'"
      });
    return route.fulfill({
      headers,
      contentType: 'text/html',
      body:
        `<script>${bridge}</script>` +
        (path === 'pages/index.html'
          ? '<h1>Start</h1><a href="../second.html">Next</a><a href="..\\second.html">Sibling</a><script type="module" src="../assets/view.js"></script>'
          : '<h1>Second</h1>')
    });
  });
  await page.goto(
    `${fixture.url}standalone-preview.html?htmlPreview=1&nodeId=node&workspaceId=workspace&path=pages/index.html`
  );
  const content = page.frameLocator('iframe:not([inert])').frameLocator('iframe');
  await expect(content.getByText('Loaded module')).toBeVisible();
  await content.getByText('Next').click();
  await expect(content.getByText('Second')).toBeVisible();
  await page.getByRole('button', { name: '后退', exact: true }).click();
  await expect(content.getByText('Loaded module')).toBeVisible();
  await content.getByText('Sibling').click();
  await expect(content.getByText('Second')).toBeVisible();
  expect(requested).toEqual(['pages/index.html', 'second.html', 'pages/index.html', 'second.html']);
});

test('Standalone HTML fills desktop and mobile widths without changing document styles', async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 844 });
  const documentReady = Promise.withResolvers<void>();
  const bridge = await mockSiteShell(page, '/preview-document');
  await page.route('**/preview-document', async (route) => {
    await documentReady.promise;
    await route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><script>${bridge}</script><meta name="viewport" content="width=device-width, initial-scale=1">
        <style>.wide { display: none } @media (min-width: 768px) {
          .wide { display: block } .narrow { display: none }
        }</style>
        <body style="background:#123456;color:white">
          <h1 class="wide">Desktop document</h1><h1 class="narrow">Mobile document</h1>
        </body>`
    });
  });
  await page.goto(
    `${fixture.url}standalone-preview.html?htmlPreview=1&nodeId=node&workspaceId=workspace&path=guide.html`,
    { waitUntil: 'domcontentloaded' }
  );
  const header = page.getByRole('main').locator('header');
  const loading = page.getByRole('main').getByRole('status');
  const iframe = page.locator('iframe');
  const frame = iframe.contentFrame().frameLocator('iframe');
  const checkWidth = (width: number) =>
    expect.poll(async () => (await iframe.boundingBox())?.width).toBe(width);
  try {
    await expect(header).toHaveCSS('background-color', 'rgb(246, 248, 250)');
    await expect(loading).toBeVisible();
    await expect(loading).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect.poll(async () => (await loading.boundingBox())?.width).toBe(1280);
  } finally {
    documentReady.resolve();
  }
  await expect(frame.locator('body')).toHaveCSS('background-color', 'rgb(18, 52, 86)');
  await checkWidth(1280);
  await expect(frame.getByRole('heading', { name: 'Desktop document' })).toBeVisible();
  await expect(header).toHaveText('guide.html');
  await expect(loading).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await checkWidth(390);
  const heading = frame.getByRole('heading', { name: 'Mobile document' });
  await expect(heading).toBeVisible();
  await heading.evaluate((element) => {
    element.ownerDocument.addEventListener(
      'contextmenu',
      (event) => ((element as HTMLElement).dataset.nativeMenu = `${!event.defaultPrevented}`),
      { once: true }
    );
  });
  await heading.click({ button: 'right' });
  await expect(heading).not.toHaveAttribute('data-native-menu', 'true');
  await expect(page.getByRole('menuitem', { name: '刷新' })).toBeVisible();
});
