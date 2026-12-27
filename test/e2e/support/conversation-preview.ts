import { HtmlPreviewPages } from '../../../mar-node/src/service/html-preview-site.js';
import { createRequire } from 'node:module';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConversationHtmlPreview } from '../../../mar-node/src/hosting/conversation-html-preview.js';
import { registerConversationPreview } from '../../../packages/server-core/src/conversation-html-preview.js';
import { hashOpaque } from '../../../packages/server-core/src/session-token.js';
import type { Page } from '@playwright/test';
import { NodeStreamMux } from '../../../packages/protocol/src/node-stream-mux.js';
import { encodeNodeRelayHandshake } from '../../../packages/protocol/src/node-stream-wire.js';

// Exercise the application's own conversation file stream, not a browser service.
export async function previewFiles(page: Page) {
  const reads: string[] = [];
  const files = new Map(
    Object.entries({
      'one.html': `<title>Preview source</title><link rel="stylesheet" href="theme.css"><link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3Ccircle cx='8' cy='8' r='8'/%3E%3C/svg%3E"><body><button style="background-image:url('tile (1).svg#first')" onclick="document.title='Clicked'">Change</button><input value="Copy me"><textarea></textarea><textarea aria-label="Other editor"></textarea><a href="two.htm" target="_blank">Next</a><a href="https://outside.invalid/">External</a><script src="app.js"></script></body>`,
      'shrink.html': '<h1>Small again</h1>',
      'repeat.html': '<img src="picture.png">'.repeat(16) + '<script src="after.js"></script>',
      'fits.html': '<link rel="stylesheet" href="fits.css"><p>Fits</p><b>Image</b>',
      'fits.css': 'b{background:url(picture.png)}'.repeat(8) + 'p{color:rgb(10,20,30)}',
      'repeat-css.html':
        '<link rel="stylesheet" href="repeat.css"><script src="after.js"></script>',
      'repeat.css':
        'p{background:url(picture.png)}'.repeat(10) + 'b{background:url(tile%20%281%29.svg)}',
      'picture.png': 'x'.repeat(1024 * 1024),
      'after.js': '',
      'over.html': '<img src="large.png">',
      'large.png': 'small',
      'demo/start.html': `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>测试页面</title>
        <link rel="stylesheet" href="../theme.css"></head><body><h1>真实页面</h1>
        <a href="?id=7&amp;name=中文#result">Show detail</a><a href="#note">Note</a><p id="note"></p><p id="result"></p>
        <script>document.querySelector('#result').textContent=Array.from(new URLSearchParams(location.search).values()).join(':')</script>
        <input aria-label="Draft"><output>Loading</output><img alt="sample" src="./图 标.svg">
        <script type="module">const {value}=await import('../dynamic.mjs');
          const data=await fetch('./数据.json?v=2').then(r=>r.json());
          document.querySelector('output').textContent='总计 '+(value+data.value)</script></body></html>`,
      'demo/图 标.svg':
        '<svg xmlns="http://www.w3.org/2000/svg" width="23" height="13"><circle r="8"/></svg>',
      'demo/数据.json': '{"value":10}',
      'dynamic.mjs': 'export const value=42',
      'data.json': '{"value":7}',
      'two.htm': '<title>Ready: two.htm</title><h1>Second</h1>',
      'app.js':
        ' '.repeat(512 * 1024) +
        `document.title='Ready: one.html';
       window.addEventListener('message',e=>{if(e.ports.length)document.body.dataset.foreignChannel='true'});`,
      'tile.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
      'theme.css': `/* previously url(large.png) */
        button{color:rgb(10, 20, 30)}
        input{background-image:url("tile%20%281%29.svg#second")}
        body::after{content:'url(large.png)'}`
    })
  );
  const projections = Array.from(files, ([name, source], index) => ({
    id: name.includes('/') ? 'demo-' + index : name,
    conversationId: 'conversation-1',
    relativePath: name === 'tile.svg' ? 'tile (1).svg' : name,
    category: 'FILE' as const,
    displayName: name,
    mimeType: name.endsWith('.js')
      ? 'text/javascript'
      : name.endsWith('.css')
        ? 'text/css'
        : 'text/html',
    size:
      name === 'shrink.html'
        ? 17 * 1024 * 1024
        : name === 'large.png'
          ? 16 * 1024 * 1024
          : Buffer.byteLength(source),
    source: 'AGENT' as const,
    createdAt: 1,
    updatedAt: 1
  }));
  const root = await mkdtemp(join(tmpdir(), 'chat-preview-'));
  const app: Parameters<typeof registerConversationPreview>[0]['app'] = createRequire(
    new URL('../../../packages/server-core/package.json', import.meta.url)
  )('fastify')();
  const pages = new HtmlPreviewPages();
  let changed: ((previewId: string) => Promise<void>) | undefined;
  const resolveSiteFile = async (path: string) => {
    const file = projections.find((f) => f.relativePath === path);
    if (!file) throw new Error('CONVERSATION_FILE_NOT_FOUND');
    return { file: { ...file, sitePath: path }, path: join(root, path) };
  };
  page.once('close', () => {
    pages.clear();
    void app.close().then(() => rm(root, { recursive: true, force: true }));
  });
  await mkdir(join(root, 'demo'));
  await Promise.all(
    projections.map((file) =>
      writeFile(join(root, file.relativePath), files.get(file.displayName)!)
    )
  );
  app.addHook('onRequest', async (request) => {
    request.headers.cookie = 'mar_user_session=fixture';
  });
  registerConversationPreview(
    {
      app,
      publicOrigin: undefined,
      htmlPreviewOrigin: { read: async () => '' },
      database: {
        findCurrentUserSession: () => ({
          userId: 7,
          sessionHash: 'fixture',
          username: 'test',
          isAdmin: false,
          mustChangePassword: false,
          csrfTokenHash: hashOpaque('fixture')
        })
      },
      nodeControl: {
        ownsWorkbenchConnection: () => true,
        async requestConversationNode(_, op, raw) {
          const { previewId, path, offset, limit } = raw as {
            previewId: string;
            path: string;
            offset: number;
            limit: number;
          };
          if (op === 'conversation.runtime.html.preview')
            return pages.wait('conversation-1', 7, previewId, (raw as { close?: boolean }).close);
          const site = pages.open(
            'conversation-1',
            7,
            previewId,
            (notify) =>
              new ConversationHtmlPreview(previewId, resolveSiteFile, () => {
                void changed?.(previewId);
                notify();
              })
          );
          const chunk = await site.read(path, offset, limit);
          if (!offset && limit !== 1)
            reads.push(projections.find((f) => f.relativePath === path)!.id);
          return chunk;
        }
      }
    },
    async () => 'template-1'
  );
  // Use a real second origin for iframe navigation, script, fetch, and CSS requests.
  const site = await app.listen({ host: '127.0.0.1', port: 0 });
  await page.context().route(site + '/**', async (route) => {
    await route.fulfill({ response: await route.fetch() });
  });
  await page.context().route('**/conversations/conversation-1/preview-links', async (route) => {
    const result = await app.inject({
      method: 'POST',
      url: new URL(route.request().url()).pathname,
      headers: { host: new URL(site).host, 'x-csrf-token': 'fixture' },
      payload: route.request().postDataJSON()
    });
    await route.fulfill({
      status: result.statusCode,
      contentType: 'application/json',
      body: result.rawPayload
    });
  });
  await page.context().route('**/conversations/conversation-1/html-preview/**', async (route) => {
    const url = new URL(route.request().url());
    if (route.request().headers()['x-mar-preview']) {
      const result = await app.inject({
        method: 'GET',
        url: url.pathname + url.search,
        headers: route.request().headers()
      });
      return route.fulfill({
        status: result.statusCode,
        contentType: 'application/json',
        body: result.rawPayload
      });
    }
    const response = await route.fetch({ url: site + url.pathname + url.search });
    await route.fulfill({ response });
  });
  await page.route('**/conversations/conversation-1/files/metadata?*', (route) => {
    const logicalPath = new URL(route.request().url()).searchParams.get('path');
    const file = projections.find(
      (item) => '/workspace/files/' + item.relativePath === logicalPath
    );
    return file
      ? route.fulfill({
          json: { ...file, logicalPath, sitePath: file.relativePath }
        })
      : route.fulfill({ status: 404 });
  });
  for (const file of projections) {
    await page.route('**/files/' + file.id + '/metadata', (route) => route.fulfill({ json: file }));
    await page.route('**/files/' + file.id + '/stream-ticket', (route) =>
      route.fulfill({ json: { ticket: file.id } })
    );
  }
  await page.routeWebSocket(/\/api\/relay\/node-1\?conversationId=conversation-1$/u, (socket) => {
    const mux = new NodeStreamMux({
      maxStreams: 4,
      async send(bytes) {
        socket.send(Buffer.from(bytes));
      },
      async accept({ kind, grant }) {
        const html = files.get(grant);
        if (kind !== 'conversation-file-download' || html === undefined) return;
        reads.push(grant);
        return async (stream) => {
          await stream.write(Buffer.from(html));
          await stream.endWrite();
        };
      }
    });
    socket.onMessage((message) => mux.receive(message));
    socket.onClose(() => mux.disconnect());
    socket.send(Buffer.from(encodeNodeRelayHandshake({ type: 'RELAY_READY' })));
  });
  return {
    reads,
    projections,
    onChange(handler: (id: string) => Promise<void>) {
      changed = handler;
    },
    async update(id: string, content: string) {
      files.set(id, content);
      const file = projections.find((item) => item.displayName === id)!;
      file.size = Buffer.byteLength(content);
      file.updatedAt++;
      await writeFile(join(root, file.relativePath), content);
    },
    shrink(id: string) {
      const file = projections.find((item) => item.displayName === id)!;
      file.size = Buffer.byteLength(files.get(id)!);
      file.updatedAt++;
    }
  };
}
