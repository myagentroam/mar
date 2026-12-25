import { playwrightAdminPassword } from '../support/initial-admin-password.js';
import { once } from 'node:events';
import { createSocket } from 'node:dgram';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  expect,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
  type TestInfo
} from '@playwright/test';
import { NodeConnector } from '../../mar-node/src/connector.js';
import { unavailableCapabilities } from '../../mar-node/src/capabilities.js';
import { openNodeRelayPath } from '../../packages/protocol/src/node-relay-path.js';

const RelayWebSocket = createRequire(new URL('../../mar-node/package.json', import.meta.url))('ws');

test.use({
  viewport: { width: 1600, height: 900 },
  launchOptions: { args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] }
});

async function currentAdminHeaders(request: APIRequestContext, password: string) {
  // A Console reload can rotate the CSRF token issued during setup.
  const login = await request.post('/api/auth/login', { data: { username: 'admin', password } });
  expect(login.ok()).toBe(true);
  return { 'x-csrf-token': (await login.json()).csrfToken };
}

async function resetAdminPassword(
  request: APIRequestContext,
  headers: { 'x-csrf-token': string },
  password: string
) {
  const reset = await request.post('/api/auth/change-password', {
    headers,
    data: { currentPassword: password, password: playwrightAdminPassword() }
  });
  expect(reset.ok()).toBe(true);
}

test('Browser Use defaults to enabled and saves the account preference', async ({
  page,
  browserName
}) => {
  test.skip(browserName !== 'chromium', 'The account preference is browser-independent.');
  const password = 'browser-use-test-password-123';
  const login = await page.request.post('/api/auth/login', {
    data: { username: 'admin', password: playwrightAdminPassword() }
  });
  expect(login.ok()).toBe(true);
  const changed = await page.request.post('/api/auth/change-password', {
    headers: { 'x-csrf-token': (await login.json()).csrfToken },
    data: { currentPassword: playwrightAdminPassword(), password }
  });
  expect(changed.ok()).toBe(true);
  const endpoint = '/api/auth/preferences/browser-use';
  try {
    await page.goto('/console?view=settings');
    const browserSettings = page.getByRole('button', { name: /^(Browser settings|浏览器设置)$/u });
    await browserSettings.click();
    const browserUse = page.getByRole('checkbox', { name: /Browser Use/u });
    await expect(browserUse).toBeChecked();
    await expect(browserUse).toHaveAccessibleDescription(/existing sign-ins|已有的网站登录状态/u);
    await page.route(`**${endpoint}`, (route) => route.fulfill({ status: 500 }), { times: 1 });
    await browserUse.click();
    await expect(
      page.getByRole('alert').filter({
        hasText:
          /Could not save the Browser Use setting for your account|无法保存账号的 Browser Use 设置/u
      })
    ).toBeVisible();
    await expect(browserUse).toBeChecked();
    const saved = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === endpoint && response.request().method() === 'PUT'
    );
    await browserUse.uncheck();
    expect((await saved).status()).toBe(204);
    await page.reload();
    await browserSettings.click();
    await expect(browserUse).toBeEnabled();
    await expect(browserUse).not.toBeChecked();
    const preference = await page.request.get(endpoint);
    expect(await preference.json()).toEqual({ enabled: false });
  } finally {
    const headers = await currentAdminHeaders(page.request, password);
    try {
      const restored = await page.request.put(endpoint, { headers, data: { enabled: true } });
      expect(restored.status()).toBe(204);
    } finally {
      await resetAdminPassword(page.request, headers, password);
    }
  }
});

test('Workspace HTML site runs relative resources, reloads edits and survives closing the Aside', async ({
  page,
  baseURL
}, testInfo) => {
  await browserAsideJourney(page, baseURL, testInfo, 'html');
});

test('Browser Aside saves to Workspace, changes page zoom, and reattaches without reloading', async ({
  page,
  baseURL,
  browserName
}, testInfo) => {
  test.skip(
    browserName !== 'chromium',
    'This journey verifies the Chromium RFB and ICE implementation.'
  );
  await browserAsideJourney(page, baseURL, testInfo, 'interaction');
});

test('Closing the last browser page removes and reopens the outer Aside tab', async ({
  page,
  baseURL,
  browserName
}, testInfo) => {
  test.skip(browserName !== 'chromium', 'This journey uses the real Chromium browser.');
  await browserAsideJourney(page, baseURL, testInfo, 'close-last');
});

test('Browser Aside projects real Node Chromium over ICE and Server relay', async ({
  page,
  baseURL,
  browserName
}, testInfo) => {
  test.skip(
    browserName !== 'chromium',
    'This journey verifies the Chromium RFB and ICE implementation.'
  );
  // Bound individual actions so a missing event cannot exhaust account cleanup time.
  page.setDefaultTimeout(15_000);
  await browserAsideJourney(page, baseURL, testInfo, 'full');
});

test('Browser Aside finds and paints text in open shadow trees', async ({
  page,
  baseURL,
  browserName
}, testInfo) => {
  test.skip(browserName !== 'chromium', 'This journey uses the real Chromium browser.');
  await browserAsideJourney(page, baseURL, testInfo, 'find');
});

for (const path of ['ice', 'relay'] as const) {
  test(`Browser picture and file bodies share one ${path} carrier`, async ({
    page,
    baseURL,
    browserName
  }, testInfo) => {
    test.skip(browserName !== 'chromium', 'This journey uses the real Chromium browser.');
    await browserAsideJourney(
      page,
      baseURL,
      testInfo,
      path === 'ice' ? 'files-ice' : 'files-relay'
    );
  });
}

test('Browser Aside uses its content size on the first address and paints the complete page', async ({
  page,
  baseURL,
  browserName
}, testInfo) => {
  test.skip(browserName !== 'chromium', 'This journey uses the real Chromium browser.');
  await browserAsideJourney(page, baseURL, testInfo, 'first-address');
});

async function submitWorkspacePath(page: Page, row: Locator, path: string): Promise<void> {
  const name = /^(Save to Workspace|保存到工作区)$/iu;
  await row.getByRole('button', { name }).click();
  const prompt = page.getByRole('dialog', { name });
  await prompt.getByRole('textbox').fill(path);
  await prompt.getByRole('button', { name }).click();
}

async function browserAsideJourney(
  page: Page,
  baseURL: string | undefined,
  testInfo: TestInfo,
  scenario:
    | 'html'
    | 'interaction'
    | 'close-last'
    | 'full'
    | 'find'
    | 'first-address'
    | 'files-ice'
    | 'files-relay'
): Promise<void> {
  // The full journey serially uploads two multi-file selections over different paths.
  test.setTimeout(scenario === 'full' ? 180_000 : 120_000);
  const directory = await mkdtemp(join(tmpdir(), 'mar-browser-aside-'));
  const requests: string[] = [];
  let remoteViewport: { width: number; height: number; narrow: boolean } | undefined;
  const largeFile = Buffer.alloc(9 * 1024 * 1024 + 17, 0x61);
  const longTabTitle = 'ICE fixture — A long webpage title showing how the browser tab fades';
  const favicon = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGP47NtIEmIY1TCqYfhqAAAlYMEQZSHRQgAAAABJRU5ErkJggg==',
    'base64'
  );
  let canceledRequests = 0;
  let failPage = true;
  let finishPage: (() => void) | undefined;
  const site = createServer((request, response) => {
    requests.push(request.url ?? '');
    if (request.url === '/site-icon.png') {
      response.writeHead(200, { 'content-type': 'image/png' }).end(favicon);
      return;
    }
    if (request.url === '/first-address') {
      response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html>
        <title>First viewport fixture</title>
        <style>html { overflow: hidden }
          body { margin: 0; display: grid; width: 100vw; height: 100vh;
            grid-template: repeat(2, 1fr) / repeat(2, 1fr); }
        </style>
        <div style="background:#f00"></div><div style="background:#0f0"></div>
        <div style="background:#00f"></div><div style="background:#ff0"></div>
        <script>
          fetch('/initial-viewport?width=' + innerWidth + '&height=' + innerHeight);
          document.addEventListener('click', () => {
            const colors = ['#0ff', '#f0f', '#f00', '#0f0'];
            document.querySelectorAll('div').forEach((tile, i) => tile.style.backgroundColor = colors[i]);
          });
        </script>`);
      return;
    }
    if (request.url?.startsWith('/initial-viewport?')) {
      response.writeHead(204).end();
      return;
    }
    if (request.url?.startsWith('/viewport-size?')) {
      const params = new URLSearchParams(request.url.split('?')[1]);
      remoteViewport = {
        width: Number(params.get('width')),
        height: Number(params.get('height')),
        narrow: params.get('narrow') === 'true'
      };
      response.writeHead(204).end();
      return;
    }
    if (request.url === '/retry-page' && failPage) {
      response.destroy();
      return;
    }
    if (request.url === '/retry-page') {
      response
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end('<title>Retry fixture</title><body style="background:rgb(0,0,200)"></body>');
      return;
    }
    if (request.url?.startsWith('/pending-headers')) {
      // Keep the previous document visible until Chromium supersedes this navigation.
      return;
    }
    if (request.url === '/loading-page') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.write('<title>Loading fixture</title><p>Loading fixture</p>');
      finishPage = () => response.end();
      return;
    }
    if (request.url?.startsWith('/files/')) {
      const file = request.url.split('/').at(-1)!;
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${file}"`,
        'content-length': largeFile.length
      });
      if (file === 'cancel.bin' || file === 'fail.bin') {
        response.write(largeFile.subarray(0, file === 'cancel.bin' ? 1024 * 1024 : 128));
        if (file === 'cancel.bin') response.once('close', () => canceledRequests++);
        else {
          const timer = setTimeout(() => response.destroy(), 200);
          response.once('close', () => clearTimeout(timer));
        }
      } else response.end(largeFile);
      return;
    }
    if (request.url === '/page-find') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>
        <title>Field notes — Find in page demo</title>
        <style>
          body { margin: 3rem auto; padding: 0 2rem; max-width: 43rem; background: #f8fafc; color: #192538; font: 18px/1.65 system-ui; }
          h1 { font-size: 2.2rem; line-height: 1.1; }
          h2 { font-size: 1.25rem; margin: 1.7rem 0 0.2rem; }
          p { margin: 0.15rem 0; }
          header { text-transform: uppercase; letter-spacing: 0.13em; color: #496582; font-size: 0.75rem; font-weight: 700; }
        </style>
        <header>North coast journal</header>
        <h1>Notes from the shoreline</h1>
        <p>A short walking guide for the calm hours before sunrise.</p>
        <h2>01 · The harbour path</h2>
        <p>Follow the lantern past the old boathouse.</p>
        <h2>02 · The headland</h2>
        <p>Look for the <strong>Lantern</strong> at the bend in the trail.</p>
        <h2>03 · The return</h2>
        <p>At dusk, a lantern marks the way back to the harbour.</p>
        <p hidden>lantern</p>
        <div id="shadow-fixture"><span>shadow beacon</span><span slot="unused">shadow beacon</span></div>
        <div id="reordered-fixture"><span>signal</span><span>reordered </span></div>
        <script>
          document.querySelector('#shadow-fixture').attachShadow({ mode: 'open' }).innerHTML =
            '<a href="#beacon">Shadow <strong>beacon</strong></a><slot>shadow beacon</slot>' +
            '<span hidden>shadow beacon</span><div id="nested"></div>';
          document.querySelector('#shadow-fixture').shadowRoot.querySelector('#nested')
            .attachShadow({ mode: 'open' }).textContent = 'Shadow beacon';
          const reordered = document.querySelector('#reordered-fixture');
          const manual = reordered.attachShadow({ mode: 'open', slotAssignment: 'manual' });
          manual.innerHTML = '<slot></slot>';
          manual.firstChild.assign(reordered.lastChild, reordered.firstChild);
        </script>`);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>
      <title>${request.url === '/relay' ? 'Relay fixture' : request.url === '/ice' ? longTabTitle : 'ICE fixture'}</title>
      <link rel="icon" href="/site-icon.png">
      <style>body{margin:0;background:${request.url === '/relay' ? 'rgb(200,0,0)' : request.url === '/ice' ? 'rgb(0,200,0)' : 'white'}}a{position:absolute;left:76%;top:20%;width:8%;height:10%;background:blue}</style>
      <a href="/clicked" aria-label="Click the Node page"></a>
      <a style="left:55%" href="/pending-headers?link" aria-label="Slow link"></a>
      ${['/ice', '/relay'].includes(request.url ?? '') ? '<textarea aria-label="Context menu fixture" style="position:absolute;left:25%;top:65%;width:25%;height:8%"></textarea>' : ''}
      ${request.url === '/touch' ? `<input id="touch-field" style="position:absolute;left:24%;top:8%;width:18%;height:8%"><button id="touch-check" style="position:fixed;left:76%;top:8%;width:17%;height:8%">Check draft</button><input id="touch-slider" type="range" value="0" style="position:absolute;left:10%;top:60%;width:70%;height:8%;margin:0"><div style="height:200vh"></div>` : ''}
      <script>
        function publishViewport() {
          fetch('/viewport-size?' + new URLSearchParams({ width: innerWidth, height: innerHeight, narrow: matchMedia('(max-width: 500px)').matches }));
        }
        addEventListener('resize', publishViewport);
        publishViewport();
      </script>
      <label style="position:absolute;left:20%;top:20%;width:20%;height:10%;background:yellow">
        Choose file <input type="file" multiple hidden>
      </label>
      <div style="position:absolute;left:20%;top:40%;width:60%;display:flex">
        <a style="position:static;width:33%;background:orange" href="/files/${request.url === '/relay' ? 'relay' : 'ice'}.bin">Download</a>
        <a style="position:static;width:33%;background:lime" href="/files/cancel.bin">Slow</a>
        <a style="position:static;width:33%;background:pink" href="/files/fail.bin">Fail</a>
      </div>
      <script>
        if (location.pathname === '/touch') {
          const field = document.querySelector('#touch-field');
          document.addEventListener('scroll', () => fetch('/touch-scrolled'), { once: true });
          document.addEventListener('touchstart', ({ touches }) => {
            if (touches[0].clientX < 2) fetch('/touch-edge');
          });
          field.addEventListener('input', ({ target }) => fetch('/typed?text=' + encodeURIComponent(target.value)));
          document.querySelector('#touch-slider').addEventListener('change', ({ target }) => fetch('/slider?value=' + target.value));
          document.querySelector('#touch-check').addEventListener('click', () => fetch('/draft?text=' + encodeURIComponent(field.value)));
        }
        document.addEventListener('mouseup', ({ clientX }) => {
          if (clientX > innerWidth * 0.7) fetch('/released');
        });
        document.querySelector('textarea')?.addEventListener('input', ({ target }) =>
          fetch('/context-pasted?' + new URLSearchParams({ route: location.pathname, text: target.value })));
        document.addEventListener('keydown', ({ code, key, altKey, ctrlKey, shiftKey }) => {
          if ((altKey || ctrlKey) && key.toLowerCase() === 'w') fetch('/unexpected-close');
          if (key === 'ArrowRight') fetch('/key-next');
          if (code === 'KeyY') fetch('/key-press?' + new URLSearchParams({ key, altKey, ctrlKey, shiftKey }));
        });
        document.addEventListener('keyup', ({ code, key, altKey, ctrlKey, shiftKey }) => {
          if (code === 'KeyY') fetch('/key-release?' + new URLSearchParams({ key, altKey, ctrlKey, shiftKey }));
        });
        document.querySelector('input').addEventListener('change', async ({ target }) => {
          const file = target.files[0];
          if (file) fetch('/received?name=' + encodeURIComponent(file.name) + '&size=' + file.size + '&count=' + target.files.length + '&first=' + encodeURIComponent(await file.slice(0, 1).text()) + '&last=' + encodeURIComponent(await file.slice(-1).text()));
        });
      </script>`);
  });
  let connector: NodeConnector | undefined;
  let headers: { 'x-csrf-token': string } | undefined;
  const password = 'browser-aside-test-password-123';
  const nodeName = `Browser Aside ${basename(directory)}`;
  try {
    await writeFile(
      join(directory, 'workspace-preview.html'),
      '<title>Workspace preview fixture</title><h1>Workspace HTML</h1>'
    );
    site.listen(0, '127.0.0.1');
    await once(site, 'listening');
    const local = site.address();
    if (!local || typeof local === 'string') throw new Error('FIXTURE_ADDRESS');
    const origin = `http://127.0.0.1:${local.port}`;
    const login = await page.request.post('/api/auth/login', {
      data: { username: 'admin', password: playwrightAdminPassword() }
    });
    expect(login.ok()).toBe(true);
    const changed = await page.request.post('/api/auth/change-password', {
      headers: { 'x-csrf-token': (await login.json()).csrfToken },
      data: { currentPassword: playwrightAdminPassword(), password }
    });
    expect(changed.ok()).toBe(true);
    headers = { 'x-csrf-token': (await changed.json()).csrfToken };
    const token = await page.request.post('/api/node-registration-tokens', {
      headers,
      data: { displayName: nodeName }
    });
    expect(token.ok()).toBe(true);
    const serverUrl = new URL(baseURL!);
    serverUrl.port = process.env.MAR_E2E_SERVER_PORT ?? String(Number(serverUrl.port) + 1);
    const udp = createSocket('udp4');
    const listening = once(udp, 'listening');
    udp.bind(0, '0.0.0.0');
    await listening;
    const udpPort = udp.address().port;
    await new Promise<void>((resolve) => udp.close(resolve));
    connector = new NodeConnector({
      configPath: join(directory, 'node.json'),
      config: {
        serverUrl: serverUrl.origin,
        allowedRoots: [directory],
        registrationToken: (await token.json()).token,
        directTransfer: { udpPortRangeBegin: udpPort, udpPortRangeEnd: udpPort }
      },
      capabilityDetector: async () => unavailableCapabilities(),
      reconnect: false
    });
    await connector.start();
    let nodeId = '';
    await expect
      .poll(
        async () => {
          const { nodes } = (await (await page.request.get('/api/nodes')).json()) as {
            nodes: { id: string; connected: boolean; displayName: string }[];
          };
          nodeId = nodes.find((node) => node.connected && node.displayName === nodeName)?.id ?? '';
          return nodeId;
        },
        { timeout: 30_000 }
      )
      .not.toBe('');
    const registered = await page.request.post('/api/workspaces', {
      headers,
      data: { nodeId, path: directory }
    });
    expect(registered.ok(), await registered.text()).toBe(true);
    const workspaceId = (await registered.json()).workspace.id as string;
    const route = `/console?view=nodes&node=${encodeURIComponent(nodeId)}&workspace=${encodeURIComponent(workspaceId)}`;
    const browserTab = page.getByRole('tab', { name: /^(Browser|浏览器)$/u });
    const address = page.getByRole('combobox', { name: /^(Address|地址栏?)$/u });
    const canvas = page.locator('.node-browser canvas');
    async function expectContinuousPicture(change: () => Promise<void>) {
      const alpha = (element: HTMLCanvasElement) =>
        element.getContext('2d')!.getImageData(0, 0, 1, 1).data[3];
      await expect.poll(() => canvas.evaluate(alpha)).toBe(255);
      const watch = await canvas.evaluateHandle((element: HTMLCanvasElement) => {
        const context = element.getContext('2d')!;
        let empty = 0;
        let samples = 0;
        let request: number;
        function tick() {
          samples++;
          if (!context.getImageData(0, 0, 1, 1).data[3]) empty++;
          request = requestAnimationFrame(tick);
        }
        request = requestAnimationFrame(tick);
        return {
          stop() {
            cancelAnimationFrame(request);
            return { samples, empty };
          }
        };
      });
      let picture: { samples: number; empty: number };
      try {
        await change();
      } finally {
        picture = await watch.evaluate((sample) => sample.stop());
        await watch.dispose();
      }
      expect(picture.samples).toBeGreaterThan(0);
      expect(picture.empty).toBe(0);
    }
    async function expectViewportFits() {
      await expect
        .poll(async () => {
          const painted = await canvas.evaluate((element: HTMLCanvasElement) => ({
            width: element.clientWidth,
            height: element.clientHeight,
            ratio: element.width / element.height
          }));
          return {
            widthError: (remoteViewport?.width ?? 0) - painted.width,
            heightError: (remoteViewport?.height ?? 0) - painted.height,
            fits:
              painted.width > 0 &&
              painted.height > 0 &&
              Math.abs(painted.ratio - painted.width / painted.height) < 0.02,
            ratios: {
              decoded: painted.ratio,
              displayed: painted.width / painted.height
            }
          };
        })
        .toMatchObject({ widthError: 0, heightError: 0, fits: true });
    }
    const performanceInfo = page.getByRole('button', {
      name: /^(Browser streaming performance|浏览器投屏性能)$/u
    });
    const performancePanel = page.getByRole('region', {
      name: /^(Browser streaming performance|浏览器投屏性能)$/u
    });
    const relayLabel = /^(Server relay|Server 中继)$/u;
    async function checkRelay() {
      await performanceInfo.click();
      await expect(performancePanel.getByText(relayLabel)).toBeVisible({ timeout: 15_000 });
      await performanceInfo.press('Escape');
      await expect(performancePanel).toBeHidden();
    }
    const addAside = page.getByRole('button', { name: /^(Add Aside tab|添加辅助面标签页)$/u });
    const expandAside = page.getByRole('button', {
      name: /^(Open auxiliary workspace|打开辅助工作面)$/u
    });
    const addBrowser = page.getByRole('menuitem', { name: /^(Browser|浏览器)$/u });
    async function ensureWorkspace() {
      const noWorkspace = page.getByRole('heading', {
        name: /^(Select a workspace|选择一个工作区)$/iu
      });
      const expand = page
        .locator('.tree-node-row')
        .filter({ has: page.getByRole('button', { name: nodeName, exact: true }) })
        .getByRole('button', { name: /^(Expand workspaces|展开工作区)$/iu });
      const workspace = page.getByRole('button', { name: basename(directory), exact: true });
      // On a cold start Workbench may show the picker instead of restoring the route.
      await expect
        .poll(
          async () =>
            (await browserTab.isVisible()) ||
            (await addAside.isVisible()) ||
            (await expandAside.isVisible()) ||
            ((await noWorkspace.isVisible()) &&
              ((await expand.isVisible()) || (await workspace.isVisible()))),
          { timeout: 15_000 }
        )
        .toBe(true);
      if (await noWorkspace.isVisible()) {
        if (await expand.isVisible()) await expand.click();
        await workspace.click();
      }
    }
    async function openWorkspaceBrowser() {
      await ensureWorkspace();
      if (!(await browserTab.isVisible())) {
        if (await expandAside.isVisible()) await expandAside.click();
        if (!(await browserTab.isVisible())) {
          await addAside.click();
          await addBrowser.click();
        }
      }
      await expect(browserTab).toBeVisible({ timeout: 25_000 });
      await browserTab.click();
    }

    // Observe ICE readiness without replacing either production transport.
    let relayCarriers = 0;
    page.on('websocket', (socket) => {
      if (new URL(socket.url()).pathname === `/api/relay/${nodeId}`) relayCarriers++;
    });
    await page.addInitScript(
      ({ scenario, nodeId }) => {
        const Socket = window.WebSocket;
        window.WebSocket = class extends Socket {
          constructor(url: string | URL, protocols?: string | string[]) {
            if (
              scenario === 'files-ice' &&
              new URL(url, location.href).pathname === `/api/relay/${nodeId}`
            )
              throw new Error('TEST_RELAY_UNAVAILABLE');
            super(url, protocols);
            if (new URL(url, location.href).pathname === '/api/workbench/live') {
              this.addEventListener('open', () => {
                const root = document.documentElement;
                root.dataset.workbenchConnections = String(
                  Number(root.dataset.workbenchConnections ?? 0) + 1
                );
              });
              const drop = () => this.close(4001, 'test reconnect');
              window.addEventListener('test-drop-workbench', drop, { once: true });
              this.addEventListener('close', () =>
                window.removeEventListener('test-drop-workbench', drop)
              );
            }
          }
        };
        const createPeer = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends createPeer {
          constructor(config?: RTCConfiguration) {
            if (scenario === 'files-relay') throw new Error('TEST_ICE_UNAVAILABLE');
            super(config);
            this.addEventListener('connectionstatechange', () => {
              if (this.connectionState === 'connected')
                document.documentElement.dataset.iceConnected = 'true';
            });
          }
          createDataChannel(label: string, options?: RTCDataChannelInit) {
            const root = document.documentElement;
            root.dataset.dataChannels = [
              ...(root.dataset.dataChannels?.split(',') ?? []),
              label
            ].join(',');
            return super.createDataChannel(label, options);
          }
        };
      },
      { scenario, nodeId }
    );
    if (scenario === 'html') {
      await writeFile(
        join(directory, 'workspace-preview.html'),
        `<title>Workspace preview fixture</title><input><output></output><script type="module">import {value} from './site.mjs';document.querySelector('output').textContent=value+await fetch('./data.txt').then(r=>r.text())</script>`
      );
      await writeFile(join(directory, 'site.mjs'), "export const value='Site: '");
      await writeFile(join(directory, 'data.txt'), 'first');
    }
    await page.goto(route);
    await ensureWorkspace();
    await expect(addAside.or(expandAside).first()).toBeVisible({ timeout: 15_000 });
    if (await expandAside.isVisible()) await expandAside.click();
    await expect(browserTab).toHaveCount(0);
    if (scenario === 'html') {
      const panel = page.locator('.workspace-aside');
      await panel.getByRole('tab', { name: /^(Files|文件)$/u }).click();
      await panel
        .getByRole('treeitem', { name: 'workspace-preview.html' })
        .click({ button: 'right' });
      await page.getByRole('menuitem', { name: /^(Preview|预览)$/u }).click();
      const tab = panel.getByRole('tab', { name: 'Workspace preview fixture' });
      const frame = panel.frameLocator('.html-preview-frame:not([inert])').frameLocator('iframe');
      await expect(frame.locator('output')).toHaveText('Site: first', { timeout: 15000 });
      await expect(tab).toBeVisible();
      await expect(browserTab).toHaveCount(0);
      const input = frame.locator('input');
      await input.fill('unsaved');
      const original = await panel.locator('.html-preview-frame').getAttribute('src');
      for (const group of ['CHILD', 'MAIN']) {
        const accepted = page.waitForResponse(
          (response) =>
            response.url().endsWith('/watch') &&
            response.url().includes('/workspaces/') &&
            response.request().postDataJSON()?.topics?.sessionGroup === group
        );
        await page
          .locator(`.conversation-sidebar input[value="${group}"]`)
          .evaluate((el: HTMLInputElement) => el.click());
        await (await accepted).finished();
        await expect(frame.locator('output')).toHaveText('Site: first');
        await expect(input).toHaveValue('unsaved');
        expect(await input.evaluate(async () => (await fetch('./data.txt')).text())).toBe('first');
        await expect(panel.locator('.html-preview-frame')).toHaveAttribute('src', original!);
      }
      await writeFile(join(directory, 'data.txt'), 'updated');
      await expect(frame.locator('output')).toHaveText('Site: updated', { timeout: 10000 });
      await page.screenshot({ path: testInfo.outputPath('workspace-site.png') });
      const url = await panel.locator('.html-preview-frame:not([inert])').getAttribute('src');
      expect(url).toContain('/html-preview/workspace-preview.html');
      // Headless tabs do not reliably background their opener. Force the race
      // by delaying the new tab's frame until the foreground Watch is gone.
      const stopped = page.waitForResponse(
        (response) =>
          response.request().method() === 'DELETE' &&
          response.url().includes('/workspaces/') &&
          response.url().endsWith('/watch')
      );
      await page.context().route(
        '**/html-preview/workspace-preview.html',
        async (route) => {
          await page.evaluate(() => {
            Object.defineProperty(document, 'visibilityState', {
              configurable: true,
              value: 'hidden'
            });
            document.dispatchEvent(new Event('visibilitychange'));
          });
          await (await stopped).finished();
          await route.continue();
        },
        { times: 1 }
      );
      const popup = page.waitForEvent('popup');
      await panel.getByRole('button', { name: /^(Open in browser|在浏览器中打开)$/u }).click();
      const external = await popup;
      expect((await stopped).ok()).toBe(true);
      expect(new URL(external.url()).pathname).toMatch(
        /\/workspaces\/[^/]+\/html-preview\/workspace-preview\.html$/u
      );
      await expect(external.frameLocator('iframe').locator('output')).toHaveText('Site: updated');
      await external.reload();
      await expect(external.frameLocator('iframe').locator('output')).toHaveText('Site: updated');
      await page.evaluate(() => {
        Reflect.deleteProperty(document, 'visibilityState');
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await expect(panel.locator('.html-preview-frame:not([inert])')).toHaveAttribute('src', url!);
      await panel
        .getByRole('button', { name: /^(Close|关闭) Workspace preview fixture$/u })
        .click();
      await expect(tab).toHaveCount(0);
      await external.reload();
      await expect(external.frameLocator('iframe').locator('output')).toHaveText('Site: updated');
      await writeFile(join(directory, 'data.txt'), 'independent');
      await expect(external.frameLocator('iframe').locator('output')).toHaveText(
        'Site: independent'
      );
      await external.close();
      return;
    }
    await addAside.click();
    await expect(browserTab).toHaveCount(0);
    await expect(addAside).toHaveAttribute('aria-expanded', 'true');
    await expect(addBrowser).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('browser-aside-add.png'),
      animations: 'disabled'
    });
    await addBrowser.click();
    await expect(browserTab).toHaveAttribute('aria-selected', 'true');
    if (scenario !== 'files-relay')
      await page.waitForFunction(
        () => document.documentElement.dataset.iceConnected === 'true',
        undefined,
        { timeout: 15_000 }
      );
    const newWebTab = page.getByRole('button', { name: /^(New tab|新建标签页)$/u });
    const tabRow = page.locator('.node-browser-tabs').getByRole('tablist');
    async function captureBrowserChrome(name: string) {
      const aside = (await page.locator('.workspace-aside').boundingBox())!;
      const toolbar = (await page.locator('.node-browser-toolbar').boundingBox())!;
      await page.screenshot({
        path: testInfo.outputPath(name),
        animations: 'disabled',
        clip: {
          x: aside.x,
          y: aside.y,
          width: aside.width,
          height: toolbar.y + toolbar.height - aside.y
        }
      });
    }
    const blankAddress = page.getByRole('combobox', { name: /^(Enter a web address|输入网址)$/u });
    const blankForm = page.locator('form').filter({ has: blankAddress });
    async function checkBlankAddressSizing(name: string) {
      const icon = blankForm.locator('svg[aria-hidden="true"]');
      const rootFontSize = await page
        .locator('html')
        .evaluate((html) => parseFloat(getComputedStyle(html).fontSize));
      const fontSize = await blankAddress.evaluate((input) =>
        parseFloat(getComputedStyle(input).fontSize)
      );
      expect(fontSize).toBeGreaterThanOrEqual(rootFontSize);
      const glyph = (await icon.boundingBox())!;
      const input = (await blankAddress.boundingBox())!;
      expect(glyph.width).toBeCloseTo(fontSize * 1.25, 1);
      expect(Math.abs(glyph.y + glyph.height / 2 - (input.y + input.height / 2))).toBeLessThan(1);
      await expect(blankForm).toBeInViewport({ ratio: 0.99 });
      await blankForm.screenshot({ path: testInfo.outputPath(name), animations: 'disabled' });
    }
    await expect(tabRow.getByRole('tab', { name: /^(Blank|空白页)$/u })).toBeVisible();
    await expect(blankAddress).toBeVisible();
    await expect(canvas).toBeHidden();
    if (scenario === 'first-address') {
      const size = await page.locator('.node-browser-body').evaluate((element) => ({
        width: element.clientWidth,
        height: element.clientHeight
      }));
      await page.evaluate(() => {
        const context = CanvasRenderingContext2D.prototype;
        context.drawImage = new Proxy(context.drawImage, {
          apply(draw, receiver: CanvasRenderingContext2D, args) {
            Reflect.apply(draw, receiver, args);
            const target = receiver.canvas;
            if (!target.matches('.node-browser canvas') || target.dataset.firstContentFrame) return;
            const colors = [
              [0.25, 0.25],
              [0.75, 0.25],
              [0.25, 0.75],
              [0.75, 0.75]
            ].map(([x, y]) => {
              const rgb = receiver.getImageData(target.width * x!, target.height * y!, 1, 1).data;
              return [...rgb.subarray(0, 3)].map((channel) => (channel > 128 ? '1' : '0')).join('');
            });
            // Ignore blank/loading pictures, but record the first one containing the test page.
            if (colors.some((color) => color !== '111' && color !== '000'))
              target.dataset.firstContentFrame = colors.join(',');
          }
        });
      });
      await blankAddress.fill(`${origin}/first-address`);
      await blankAddress.press('Enter');
      await expect
        .poll(() => requests.find((path) => path.startsWith('/initial-viewport?')))
        .toBe(`/initial-viewport?width=${size.width}&height=${size.height}`);
      await expect(canvas).toBeVisible();
      await expect(canvas).toHaveAttribute('data-first-content-frame', '100,010,001,110');
      const performance = page.getByRole('button', {
        name: /^(Browser streaming performance|浏览器投屏性能)$/u
      });
      await performance.click();
      await page
        .getByRole('combobox', { name: /^(Picture quality preference|画质偏好)$/u })
        .click();
      await page.getByRole('option', { name: /^(Low|低)$/u, exact: true }).click();
      await expect(
        page.getByText(/^(Current picture quality|当前画质)$/u).locator('+ dd')
      ).toHaveText(/^(Low|低)$/u);
      await performance.click();
      // A single interaction on an otherwise static page must repaint the whole
      // surface, without a splitter drag or a reload to wake up capture.
      await canvas.click({ position: { x: 24, y: 24 } });
      await expect
        .poll(() =>
          canvas.evaluate((element: HTMLCanvasElement) => {
            const context = element.getContext('2d')!;
            return [
              [0.15, 0.15],
              [0.85, 0.15],
              [0.15, 0.85],
              [0.85, 0.85]
            ]
              .map(([x, y]) => {
                const rgb = context.getImageData(
                  element.width * x!,
                  element.height * y!,
                  1,
                  1
                ).data;
                return [...rgb.subarray(0, 3)]
                  .map((channel) => (channel > 128 ? '1' : '0'))
                  .join('');
              })
              .join(',');
          })
        )
        .toBe('011,101,100,010');
      expect(
        await page.locator('.node-browser-body').evaluate((element) => ({
          width: element.clientWidth,
          height: element.clientHeight
        }))
      ).toEqual(size);
      return;
    }
    await expect(page.locator('.node-browser-body')).toHaveCSS('background-color', /rgba?\(/u);
    await checkBlankAddressSizing('browser-blank-address-desktop.png');
    await page.screenshot({ path: testInfo.outputPath('browser-blank.png') });
    await expect(newWebTab).toBeEnabled();
    const initialTab = (await tabRow.getByRole('tab').first().boundingBox())!;
    const newWebTabBox = (await newWebTab.boundingBox())!;
    expect(newWebTabBox.x - initialTab.x - initialTab.width).toBeLessThan(60);
    expect(newWebTabBox.x).toBeGreaterThan(initialTab.x + initialTab.width);
    await newWebTab.click();
    await expect(tabRow.getByRole('tab')).toHaveCount(2);
    await expect(tabRow.getByRole('tab').last()).toHaveAttribute('aria-selected', 'true');
    await blankAddress.fill(`127.0.0.1:${local.port}/ice`);
    await blankAddress.press('Enter');
    await expect(address).toHaveValue(`${origin}/ice`);
    await expect(blankAddress).toHaveCount(0);
    await expect(tabRow.getByRole('tab')).toHaveCount(2);
    await expect.poll(() => requests.includes('/ice')).toBe(true);
    if (scenario === 'close-last') {
      await tabRow.locator('.browser-web-tab-close').first().click();
      await expect(tabRow.getByRole('tab')).toHaveCount(1);
      await expect(browserTab).toBeVisible();
      await tabRow.locator('.browser-web-tab-close').click();
      await expect(browserTab).toHaveCount(0);
      await openWorkspaceBrowser();
      await expect(tabRow.getByRole('tab')).toHaveCount(1);
      await expect(blankAddress).toBeVisible();
      await page.getByRole('button', { name: /^(Browser commands|浏览器命令)$/u }).click();
      // Recently closed pages live in the Chromium instance, not in the outer Aside tab.
      const reopen = page.getByRole('menuitem', {
        name: /^(Reopen closed tab|重新打开已关闭的标签页)$/u
      });
      await expect(reopen).toBeEnabled();
      await reopen.click();
      await expect(address).toHaveValue(`${origin}/ice`);
      return;
    }
    await expectViewportFits();
    if (scenario === 'files-ice' || scenario === 'files-relay') {
      const path = scenario === 'files-ice' ? 'ice' : 'relay';
      if (path === 'relay') {
        await address.fill(`${origin}/relay`);
        await address.press('Enter');
        await expect(address).toHaveValue(`${origin}/relay`);
      }
      await upload(path);
      await download('saved', path);
      if (path === 'ice') {
        expect(relayCarriers).toBe(0);
        const channels = await page.locator('html').getAttribute('data-data-channels');
        expect(channels?.split(',')).toEqual(['mar-node-stream']);
      } else expect(relayCarriers).toBe(1);
      return;
    }
    if (scenario === 'find') {
      await verifyFind(`${origin}/ice`);
      return;
    }
    if (scenario === 'interaction') {
      await expect
        .poll(() =>
          canvas.evaluate((element: HTMLCanvasElement) => {
            const pixel = element.getContext('2d')!.getImageData(5, 5, 1, 1).data;
            return pixel[1]! > 150 && pixel[0]! < 50;
          })
        )
        .toBe(true);
      const target = await canvasPoint(0.3, 0.415);
      await page.mouse.click(target.x, target.y);
      await expect.poll(() => requests.includes('/files/ice.bin')).toBe(true);
      await page.getByRole('button', { name: /^(Downloads|下载)$/u }).click();
      const downloads = page.getByRole('dialog', { name: /^(Downloads|下载)$/u });
      const row = downloads.getByRole('listitem').filter({ hasText: 'ice.bin' });
      await expect(
        row.getByRole('button', { name: /^(Save to Workspace|保存到工作区)$/iu })
      ).toBeEnabled();
      await submitWorkspacePath(page, row, 'workspace-copy.bin');
      await expect(row.getByText(/workspace-copy\.bin/u)).toBeVisible();
      expect((await readFile(join(directory, 'workspace-copy.bin'))).equals(largeFile)).toBe(true);
      await submitWorkspacePath(page, row, 'workspace-copy.bin');
      await expect(row.getByText(/^(A file already exists|该路径已有文件)/u)).toBeVisible();
      await submitWorkspacePath(page, row, '../outside.bin');
      await expect(row.getByText(/^(Choose a path|请选择)/u)).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(downloads).toBeHidden();

      const commands = page.getByRole('button', { name: /^(Browser commands|浏览器命令)$/u });
      const menu = page.getByRole('menu', { name: /^(Browser commands|浏览器命令)$/u });
      const zoom110 = menu.getByRole('menuitem', { name: /^(Reset zoom|重置缩放).*110%/u });
      await commands.click();
      await menu.getByRole('menuitem', { name: /^(Zoom in|放大网页)$/u }).click();
      await expect(zoom110).toBeEnabled();
      await page.keyboard.press('Escape');

      const visits = requests.filter((path) => path === '/ice').length;
      const workbenchConnections = () =>
        page.locator('html').getAttribute('data-workbench-connections');
      const connections = Number(await workbenchConnections());
      await page.evaluate(() => window.dispatchEvent(new Event('test-drop-workbench')));
      await expect
        .poll(async () => Number(await workbenchConnections()), { timeout: 20_000 })
        .toBeGreaterThan(connections);
      await expect(address).toHaveValue(`${origin}/ice`, { timeout: 20_000 });
      await expectViewportFits();
      await commands.click();
      await expect(zoom110).toBeEnabled();
      expect(requests.filter((path) => path === '/ice')).toHaveLength(visits);
      await zoom110.click();
      await page.keyboard.press('Escape');
      const closeTab = tabRow.getByRole('button', { name: new RegExp(longTabTitle, 'u') });
      await closeTab.click();
      await expect(tabRow.getByRole('tab')).toHaveCount(1);
      await commands.click();
      await menu
        .getByRole('menuitem', { name: /^(Reopen closed tab|重新打开已关闭的标签页)$/u })
        .click();
      await expect(tabRow.getByRole('tab', { name: longTabTitle, exact: true })).toBeVisible();
      await expect(address).toHaveValue(`${origin}/ice`);
      return;
    }
    async function expectSiteIcon(tabName: string) {
      const icon = tabRow.getByRole('tab', { name: tabName, exact: true }).locator('img');
      await expect(icon).toHaveAttribute('src', /^data:image\/png;base64,/u);
      await expect
        .poll(() =>
          icon.evaluate((image: HTMLImageElement) => {
            if (!image.complete || !image.naturalWidth) return [];
            const canvas = new OffscreenCanvas(16, 16).getContext('2d')!;
            canvas.drawImage(image, 0, 0);
            return [...canvas.getImageData(8, 8, 1, 1).data];
          })
        )
        .toEqual([243, 77, 129, 255]);
    }
    await expectSiteIcon(longTabTitle);
    const longTab = tabRow.getByRole('tab', { name: longTabTitle, exact: true });
    await expect(longTab.locator('.browser-tab-clip')).toHaveCSS('mask-image', /linear-gradient/u);
    await expect(longTab.locator('.browser-tab-clip')).toHaveCSS('text-overflow', 'clip');
    await expect(tabRow.getByRole('tab').first().locator('.browser-tab-clip')).toHaveCSS(
      'mask-image',
      'none'
    );
    await expect(page.locator('.node-browser-tabs')).toHaveCSS('border-bottom-width', '1px');
    const activeWebTab = longTab.locator('..');
    await expect(activeWebTab).toHaveCSS('border-top-left-radius', /^(?:[89]|[1-9]\d+)px$/u);
    await expect(activeWebTab).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(tabRow.getByRole('tab').first().locator('..')).toHaveCSS(
      'background-color',
      'rgba(0, 0, 0, 0)'
    );
    await captureBrowserChrome('browser-chrome-tabs-desktop.png');
    await page.screenshot({
      path: testInfo.outputPath('browser-site-tab.png'),
      animations: 'disabled'
    });
    await performanceInfo.click();
    const directDescription = await page
      .locator('.workspace-tab [aria-description].direct-available-node:visible')
      .first()
      .getAttribute('aria-description', { timeout: 15_000 });
    expect(directDescription).toBeTruthy();
    await expect(performancePanel.getByText(directDescription!, { exact: true })).toBeVisible();
    await expect(
      performancePanel.getByRole('combobox', { name: /^(Picture quality preference|画质偏好)$/u })
    ).toBeVisible();
    await expect(performancePanel.getByText(/^[\d.,]+ (?:[kM]?bit\/s)$/u)).toBeVisible();
    await expect(performancePanel.getByText(/^[\d.,]+ fps$/u)).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('browser-performance-ice.png') });
    await performanceInfo.press('Escape');
    await expect(performancePanel).toBeHidden();
    const navigation = page.getByRole('group', { name: /^(Page navigation|网页导航)$/u });
    await expect(navigation.getByRole('button')).toHaveCount(3);
    const slowLink = await canvasPoint(0.59, 0.25);
    await page.mouse.click(slowLink.x, slowLink.y, { button: 'right' });
    await page
      .getByRole('menuitem', { name: /^(Open link in new tab|在新标签页中打开链接)$/u })
      .click();
    await expect.poll(() => requests.includes('/pending-headers?link')).toBe(true);
    await expect(tabRow.getByRole('tab')).toHaveCount(3);
    await longTab.click();
    await expect(longTab).toHaveAttribute('aria-selected', 'true');
    await tabRow.locator('.browser-web-tab-close').last().click();
    await expect(tabRow.getByRole('tab')).toHaveCount(2);
    await address.fill(`${origin}/pending-headers`);
    await address.press('Enter');
    await expect.poll(() => requests.includes('/pending-headers')).toBe(true);
    const blankTab = tabRow.getByRole('tab').first();
    await blankTab.click();
    await expect(blankAddress).toBeVisible();
    await longTab.click();
    await expect(longTab).toHaveAttribute('aria-selected', 'true');
    await address.fill(`${origin}/loading-page`);
    await address.press('Enter');
    await expect.poll(() => requests.includes('/loading-page')).toBe(true);
    const busy = page.getByRole('status', { name: /^(Loading page…|正在加载网页…)$/u });
    const addressRing = busy.locator('.mar-busy-indicator');
    const activeTab = tabRow.getByRole('tab', { selected: true });
    const tabRing = activeTab.locator('.mar-busy-indicator');
    const ringSize = await page
      .locator('html')
      .evaluate((html) => parseFloat(getComputedStyle(html).fontSize) * 0.75);
    for (const ring of [addressRing, tabRing]) {
      await expect(ring).toBeVisible();
      const width = await ring.evaluate((element) => parseFloat(getComputedStyle(element).width));
      expect(width).toBeCloseTo(ringSize, 1);
    }
    for (const [ring, control] of [
      [addressRing, address],
      [tabRing, activeTab]
    ] as const) {
      const glyph = (await ring.boundingBox())!;
      const field = (await control.boundingBox())!;
      expect(Math.abs(glyph.y + glyph.height / 2 - (field.y + field.height / 2))).toBeLessThan(1);
    }
    const stop = navigation.getByRole('button', { name: /^(Stop loading|停止加载)$/u });
    await expect(stop).toBeEnabled();
    await expect(stop.locator('[data-mar-icon="close"]')).toBeVisible();
    await captureBrowserChrome('browser-loading-rings.png');
    await page.screenshot({
      path: testInfo.outputPath('browser-loading.png'),
      animations: 'disabled'
    });
    await stop.click();
    await expect(busy).toHaveCount(0);
    finishPage?.();

    await address.fill(`${origin}/retry-page`);
    await address.press('Enter');
    await expect(address).toHaveValue(`${origin}/retry-page`);
    await expect(canvas).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('browser-navigation-failed.png'),
      animations: 'disabled'
    });
    await address.fill(`${origin}/unsubmitted`);
    const attempts = requests.filter((path) => path === '/retry-page').length;
    failPage = false;
    const reload = navigation.getByRole('button', { name: /^(Reload|刷新)$/u });
    await expectContinuousPicture(async () => {
      await reload.click();
      await expect
        .poll(() => requests.filter((path) => path === '/retry-page').length)
        .toBeGreaterThan(attempts);
      await expect(address).toHaveValue(`${origin}/retry-page`);
      await expect
        .poll(() =>
          canvas.evaluate((element: HTMLCanvasElement) => {
            const [r, g, b] = element.getContext('2d')!.getImageData(0, 0, 1, 1).data;
            return r! < 30 && g! < 30 && b! > 150;
          })
        )
        .toBe(true);
    });
    await expect(canvas).toBeVisible();
    expect(requests).not.toContain('/unsubmitted');
    await address.fill(`${origin}/ice`);
    await address.press('Enter');
    await expect(address).toHaveValue(`${origin}/ice`);
    async function canvasPoint(x: number, y: number) {
      await expectViewportFits();
      const box = (await canvas.boundingBox())!;
      return { x: box.x + box.width * x, y: box.y + box.height * y };
    }
    async function upload(label: string) {
      // The address snapshot can arrive before the first frame of the new view.
      await expect
        .poll(() =>
          canvas.evaluate((element, red) => {
            const pixel = (element as HTMLCanvasElement)
              .getContext('2d')
              ?.getImageData(5, 5, 1, 1).data;
            return (
              !!pixel &&
              (red ? pixel[0]! > 150 && pixel[1]! < 50 : pixel[1]! > 150 && pixel[0]! < 50)
            );
          }, label === 'relay')
        )
        .toBe(true);
      const target = await canvasPoint(0.3, 0.25);
      await page.mouse.click(target.x, target.y);
      const dialog = page.getByRole('dialog', {
        name: /^(Choose files for this page|为当前网页选择文件)$/u
      });
      await expect(dialog).toBeVisible();
      await dialog.getByRole('button', { name: /^(Cancel|取消)$/u }).click();
      await expect(dialog).toBeHidden();
      await page.mouse.click(target.x, target.y);
      await expect(dialog).toBeVisible();
      const largePath = join(directory, `${label}.txt`);
      await writeFile(largePath, largeFile);
      const paths = [largePath];
      for (let index = 0; index < 16; index++) {
        const path = join(directory, `additional-${index}.txt`);
        await writeFile(path, 'other');
        paths.push(path);
      }
      const [picker] = await Promise.all([
        page.waitForEvent('filechooser'),
        dialog.getByRole('button', { name: /^(Choose files|选择文件)$/u }).click()
      ]);
      await picker.setFiles(paths);
      await expect(dialog.getByText('additional-15.txt', { exact: true })).toBeVisible();
      await dialog.getByRole('button', { name: /^(Confirm upload|确认上传)$/u }).click();
      // Chromium receives the selection only after all files complete staging.
      await expect
        .poll(() => requests.filter((path) => path.startsWith(`/received?name=${label}.txt&`)), {
          timeout: 60_000
        })
        .toContain(`/received?name=${label}.txt&size=${largeFile.length}&count=17&first=a&last=a`);
    }
    async function download(action: 'saved' | 'cancel' | 'fail', route: 'ice' | 'relay') {
      const target = await canvasPoint({ saved: 0.3, cancel: 0.5, fail: 0.7 }[action], 0.415);
      const request = page.request;
      await page.mouse.click(target.x, target.y);
      const downloads = page.getByRole('button', { name: /^(Downloads|下载)$/u });
      if (action === 'cancel')
        await expect(downloads).toHaveAccessibleDescription(
          /^(1 active download|1 个下载进行中)$/u
        );
      await expect(page.getByText(/^(Download started|已开始下载)$/u).last()).toBeVisible();
      await downloads.click();
      const dialog = page.getByRole('dialog', { name: /^(Downloads|下载)$/u });
      const name = `${action === 'saved' ? route : action}.bin`;
      const row = dialog.getByRole('listitem').filter({ hasText: name });
      if (action === 'saved') {
        const save = row.getByRole('button', { name: /^(Save to device|保存到本机)$/u });
        await expect(save).toBeVisible();
        await expect(row.getByText('9 MB', { exact: true })).toBeVisible();
        const admission = page.waitForResponse(
          (response) => new URL(response.url()).pathname === '/api/browser/downloads/stream-ticket'
        );
        const pending = page.waitForEvent('download', { timeout: 20_000 });
        await save.click();
        const admitted = await admission;
        expect(admitted.ok()).toBe(true);
        const { nodeId } = (await admitted.json()) as { nodeId: string };
        const { attachmentId, id } = admitted.request().postDataJSON() as {
          attachmentId: string;
          id: string;
        };
        const csrf = (await admitted.request().allHeaders())['x-csrf-token']!;
        const ticketFor = (attachment: string) =>
          request.post(admitted.url(), {
            headers: { origin: new URL(page.url()).origin, 'x-csrf-token': csrf },
            data: { attachmentId: attachment, id }
          });
        expect((await ticketFor('12345678-1234-4234-8234-123456789012')).status()).toBe(403);
        const file = await pending;
        expect(file.suggestedFilename()).toBe(name);
        expect((await readFile((await file.path())!)).equals(largeFile)).toBe(true);
        if (route === 'relay') {
          await page.keyboard.press('Escape');
          await expect(dialog).toBeHidden();
          const next = await ticketFor(attachmentId);
          expect(next.ok()).toBe(true);
          const { ticket } = (await next.json()) as { ticket: string };
          const url = new URL(`/api/relay/${nodeId}`, serverUrl);
          const cookie = (await page.context().cookies(page.url()))
            .map(({ name, value }) => `${name}=${value}`)
            .join('; ');
          url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
          const socket = new RelayWebSocket(url, {
            headers: { cookie, origin: new URL(page.url()).origin }
          });
          socket.on('error', () => socket.terminate());
          const deadline = AbortSignal.timeout(30_000);
          const expire = () => socket.terminate();
          deadline.addEventListener('abort', expire, { once: true });
          try {
            const path = await openNodeRelayPath({
              carrier: {
                send: async (bytes) => {
                  socket.send(bytes);
                },
                close: () => socket.close(),
                onMessage: (receive) => socket.on('message', receive),
                onClose: (close) => socket.once('close', close)
              },
              maxStreams: 2,
              signal: deadline
            });
            const stream = await path.openStream(
              { kind: 'browser-file-download', grant: ticket },
              deadline
            );
            if (!stream) throw new Error('Device save stream failed to open');
            const chunks = stream[Symbol.asyncIterator]();
            const first = await chunks.next();
            expect(first.done).toBe(false);
            const aside = page.locator('.workspace-aside');
            await aside
              .getByRole('button', { name: /^(Close Browser|关闭\s*浏览器)$/u })
              .first()
              .click();
            const listing = new URL(admitted.url());
            listing.pathname = '/api/browser/downloads';
            listing.searchParams.set('attachmentId', attachmentId);
            listing.searchParams.set('offset', '0');
            await expect
              .poll(async () => (await page.request.get(listing.href)).status())
              .toBe(403);
            let offset = 0;
            for (let chunk = first; !chunk.done; chunk = await chunks.next()) {
              const bytes = Buffer.from(chunk.value);
              expect(bytes.equals(largeFile.subarray(offset, offset + bytes.byteLength))).toBe(
                true
              );
              offset += bytes.byteLength;
            }
            expect(offset).toBe(largeFile.length);
            await stream.endWrite();
          } finally {
            deadline.removeEventListener('abort', expire);
            socket.terminate();
          }
          await openWorkspaceBrowser();
          if (scenario !== 'files-relay') await checkRelay();
          return;
        }
        await row.getByRole('button', { name: /^(Delete download|删除下载)$/u }).click();
        const confirm = page.getByRole('dialog', { name: /^(Delete download|删除下载)$/u });
        await confirm.getByRole('button', { name: /^(Delete|删除)$/u }).click();
        await expect(row).toHaveCount(0);
        expect((await ticketFor(attachmentId)).status()).toBe(409);
        expect((await readFile((await file.path())!)).equals(largeFile)).toBe(true);
      } else if (action === 'cancel') {
        const previous = canceledRequests;
        await expect(row.getByRole('progressbar')).toHaveAttribute('value', '11');
        await expect(
          row.getByText(/^(1 MB of 9 MB downloaded|已下载 1 MB \/ 9 MB)$/u)
        ).toBeVisible();
        await row.getByRole('button', { name: /^(Cancel|取消)$/u }).click();
        await expect(row.getByText(/^(Canceled|已取消)$/u)).toBeVisible();
        await expect(downloads).not.toHaveAttribute('aria-describedby', /download-status/u);
        await expect.poll(() => canceledRequests).toBeGreaterThan(previous);
      } else await expect(row.getByText(/^(Failed|失败)$/u)).toBeVisible({ timeout: 20_000 });
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    }
    async function verifyContextMenu(route: 'ice' | 'relay') {
      await test.step(`Use page context menu over ${route}`, async () => {
        await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
          origin: new URL(page.url()).origin
        });
        const text = `Context ${route}`;
        const { x, y } = await canvasPoint(0.34, 0.69);
        await page.mouse.click(x, y);
        await expect(page.locator('[data-node-browser-input]')).toBeFocused();
        await page.evaluate((value) => navigator.clipboard.writeText(value), text);
        const menu = page.getByRole('menu', { name: /^(Page context menu|网页右键菜单)$/u });
        await page.mouse.click(x, y, { button: 'right' });
        await menu.getByRole('menuitem', { name: /^(Paste|粘贴)$/u }).click({ timeout: 8_000 });
        await expect
          .poll(() =>
            requests.includes(
              '/context-pasted?' + new URLSearchParams({ route: `/${route}`, text })
            )
          )
          .toBe(true);
        await page.evaluate(() => navigator.clipboard.writeText('Before menu copy'));
        await page.keyboard.press('Control+a');
        await page.mouse.click(x, y, { button: 'right' });
        await menu.getByRole('menuitem', { name: /^(Copy|复制)$/u }).click({ timeout: 8_000 });
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text);
      });
    }
    await upload('ice');
    await download('saved', 'ice');
    await download('cancel', 'ice');
    await verifyContextMenu('ice');
    const target = await canvasPoint(0.8, 0.25);
    await page.mouse.move(target.x, target.y);
    await page.mouse.down();
    await canvas.dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse', button: -1 });
    await expect.poll(() => requests.includes('/released')).toBe(true);
    await page.mouse.up();
    await page.mouse.click(target.x, target.y);
    await expect.poll(() => requests.includes('/clicked')).toBe(true);
    await expect(address).toHaveValue(`${origin}/clicked`);

    // Suppress negotiation in the client, rather than simulating a relay socket.
    await page.addInitScript(() => {
      window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
        construct() {
          throw new Error('TEST_ICE_UNAVAILABLE');
        }
      });
    });
    await page.reload();
    await openWorkspaceBrowser();
    await checkRelay();
    await expect(address).toHaveValue(`${origin}/clicked`);
    await address.fill(`${origin}/relay`);
    await address.press('Enter');
    await expect.poll(() => requests.includes('/relay')).toBe(true);
    await expect(address).toHaveValue(`${origin}/relay`);
    await expectViewportFits();
    await expectSiteIcon('Relay fixture');
    const relayWidth = remoteViewport!.width;
    const divider = page.locator('.workbench-aside').getByRole('separator');
    const dividerBox = (await divider.boundingBox())!;
    await expectContinuousPicture(async () => {
      await page.mouse.move(dividerBox.x + dividerBox.width / 2, dividerBox.y + 40);
      await page.mouse.down();
      await page.mouse.move(dividerBox.x + dividerBox.width / 2 + 90, dividerBox.y + 40, {
        steps: 8
      });
      await page.mouse.up();
      await expect.poll(() => remoteViewport?.width).toBeLessThan(relayWidth);
      await expectViewportFits();
    });
    expect(requests.filter((path) => path === '/relay')).toHaveLength(1);
    await performanceInfo.click();
    await expect(performancePanel.getByText(relayLabel)).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('browser-performance-relay.png') });
    await performanceInfo.press('Escape');
    await expect(performancePanel).toBeHidden();
    await upload('relay');
    await test.step('Finish a Relay download after closing the Browser Aside', () =>
      download('saved', 'relay'));
    await download('fail', 'relay');
    await verifyContextMenu('relay');
    for (let attempt = 0; attempt < 2; attempt++) {
      const connectCount = () =>
        page.evaluate(() => Number(document.documentElement.dataset.workbenchConnections ?? 0));
      const before = await connectCount();
      await page.evaluate(() => window.dispatchEvent(new Event('test-drop-workbench')));
      await expect.poll(connectCount, { timeout: 15_000 }).toBeGreaterThan(before);
      await checkRelay();
      await expect(address).toHaveValue(`${origin}/relay`);
    }

    async function verifyFind(previousUrl: string) {
      await address.fill(`${origin}/page-find`);
      await address.press('Enter');
      await expect(address).toHaveValue(`${origin}/page-find`);
      const finder = page.getByRole('search', { name: /^(Find in page|在网页中查找)$/u });
      await expect(async () => {
        await address.press('Control+f');
        await expect(finder).toBeVisible({ timeout: 500 });
      }).toPass({ timeout: 12000 });
      const query = finder.getByRole('textbox');
      const count = finder.getByRole('status');
      await expect(query).toBeFocused();
      await query.fill('lantern');
      await expect(count).toHaveText('1/3');
      await query.press('Shift+Enter');
      await expect(count).toHaveText('3/3');
      await query.press('Enter');
      await expect(count).toHaveText('1/3');
      await finder.getByRole('button', { name: /Next match|下一个匹配/u }).click();
      await expect(count).toHaveText('2/3');
      // Identify the highlight fills, not unrelated antialiased edge colors.
      const visibleMarks = () =>
        canvas.evaluate((element) => {
          const source = element as HTMLCanvasElement;
          const copy = document.createElement('canvas');
          copy.width = source.width;
          copy.height = source.height;
          const ctx = copy.getContext('2d')!;
          ctx.drawImage(source, 0, 0);
          const pixels = ctx.getImageData(0, 0, copy.width, copy.height).data;
          let yellow = 0;
          let orange = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            const [r, g, b] = [pixels[i]!, pixels[i + 1]!, pixels[i + 2]!];
            if (r >= 250 && Math.abs(g - 228) <= 5 && Math.abs(b - 91) <= 5) yellow++;
            if (r >= 250 && Math.abs(g - 150) <= 5 && Math.abs(b - 59) <= 5) orange++;
          }
          return { yellow: yellow > 30, orange: orange > 30 };
        });
      await expect.poll(visibleMarks).toEqual({ yellow: true, orange: true });
      await page.locator('.node-browser').screenshot({
        path: testInfo.outputPath('browser-find-in-page.png'),
        animations: 'disabled'
      });
      await query.fill('not-in-the-fixture');
      await expect(count).toHaveText('0/0');
      try {
        await expect.poll(visibleMarks).toEqual({ yellow: false, orange: false });
      } catch (error) {
        await canvas.screenshot({ path: testInfo.outputPath('browser-find-cleared-failure.png') });
        throw error;
      }
      await query.fill('shadow beacon');
      await expect(count).toHaveText('1/3');
      await expect.poll(visibleMarks).toEqual({ yellow: true, orange: true });
      await query.press('Shift+Enter');
      await expect(count).toHaveText('3/3');
      await query.fill('not-in-the-fixture');
      await expect(count).toHaveText('0/0');
      await expect.poll(visibleMarks).toEqual({ yellow: false, orange: false });
      await query.fill('reordered signal');
      await expect(count).toHaveText('1/1');
      await expect.poll(visibleMarks).toEqual({ yellow: false, orange: true });
      await query.fill('lantern');
      await expect(count).toHaveText('1/3');
      await expect.poll(visibleMarks).toEqual({ yellow: true, orange: true });
      await query.press('Escape');
      await expect(finder).toBeHidden();
      await expect(address).toBeFocused();
      await expect.poll(visibleMarks).toEqual({ yellow: false, orange: false });
      await page.getByRole('button', { name: /^(Back|后退)$/u }).click();
      await expect(address).toHaveValue(previousUrl);
    }
    await test.step('Find remote page text with the browser shortcut and paint both highlights', () =>
      verifyFind(`${origin}/relay`));

    const longHistoryPath = `/long-history?value=${'a'.repeat(350)}`;
    const longHistoryUrl = origin + longHistoryPath;
    await address.fill(longHistoryUrl);
    await address.press('Enter');
    await expect.poll(() => requests.includes(longHistoryPath)).toBe(true);
    await expect(address).toHaveValue(longHistoryUrl);
    await page.getByRole('button', { name: /^(Back|后退)$/u }).click();
    await expect(address).toHaveValue(`${origin}/relay`);
    await address.fill(longHistoryUrl);
    await address.press('Enter');
    await expect(address).toHaveValue(longHistoryUrl);
    const suggestions = page.getByRole('listbox', { name: /^(Browsing history|浏览历史)$/u });
    const relaySuggestion = suggestions.getByRole('option', {
      name: `Relay fixture ${origin}/relay`,
      exact: true
    });
    await address.fill('Relay fixture');
    await expect(relaySuggestion).toBeVisible();
    await address.press('ArrowDown');
    await expect(relaySuggestion).toHaveAttribute('aria-selected', 'true');
    await address.press('Enter');
    await expect(suggestions).toBeHidden();
    await expect(address).toHaveValue(`${origin}/relay`);

    // History selection updates the address before the remote navigation commits.
    await expect(reload).toBeEnabled();
    await expect
      .poll(() =>
        canvas.evaluate((element: HTMLCanvasElement) => [
          ...element.getContext('2d')!.getImageData(0, 0, 1, 1).data
        ])
      )
      .toEqual([200, 0, 0, 255]);
    const commands = page.getByRole('button', { name: /^(Browser commands|浏览器命令)$/u });
    await expect(commands).toBeEnabled();
    await commands.click();
    const browserMenu = page.getByRole('menu', { name: /^(Browser commands|浏览器命令)$/u });
    const browserCommands = browserMenu.getByRole('menuitem');
    await expect(browserCommands).toHaveCount(10);
    await expect(browserCommands.locator('svg')).toHaveCount(10);
    const siteMode = browserMenu.getByRole('menuitem', { name: /^(Desktop site|桌面版)$/u });
    await expect(siteMode).toHaveAttribute('aria-haspopup', 'menu');
    await expect(siteMode.locator('svg')).toHaveCount(2);
    for (const name of [
      /^(Find in page|在网页中查找)$/u,
      /^(Browsing history|浏览历史)$/u,
      /^(Reopen closed tab|重新打开已关闭的标签页)$/u,
      /^(Zoom in|放大网页)$/u,
      /^(Zoom out|缩小网页)$/u,
      /^(Clear browser cache|清理浏览器缓存)$/u,
      /^(Browser settings|浏览器设置)$/u,
      /^(Close browser|关闭浏览器)$/u
    ]) {
      await expect(browserMenu.getByRole('menuitem', { name }).locator('svg')).toHaveCount(1);
    }
    await expect(
      browserMenu.getByRole('menuitem', { name: /^(Take control|接管浏览器)$/u })
    ).toHaveCount(0);
    await expect(browserMenu.getByRole('menuitem', { name: /^(Downloads|下载)$/u })).toHaveCount(0);
    await expect(
      browserMenu.getByRole('menuitem', { name: /^(Copy selected text|复制网页所选文本)$/u })
    ).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath('browser-toolbar-menu.png'),
      animations: 'disabled'
    });
    await browserMenu.getByRole('menuitem', { name: /^(Zoom in|放大网页)$/u }).click();
    const resetZoom = browserMenu.getByRole('menuitem', { name: /^(Reset zoom|重置缩放).*110%/u });
    await expect(resetZoom).toBeEnabled();
    await resetZoom.click();
    await expect(
      browserMenu.getByRole('menuitem', { name: /^(Reset zoom|重置缩放).*100%/u })
    ).toBeDisabled();
    await page.getByRole('menuitem', { name: /^(Clear browser cache|清理浏览器缓存)$/u }).click();
    const clear = page.getByRole('dialog', { name: /^(Clear browsing data|清除浏览数据)$/u });
    await expect(
      clear.getByRole('checkbox', { name: /^(Cached images and files|缓存的图片和文件)$/u })
    ).toBeChecked();
    await expect(
      clear.getByRole('checkbox', { name: /^(Browsing history|浏览历史)$/u })
    ).not.toBeChecked();
    await expect(
      clear.getByRole('checkbox', { name: /^(Cookies and site data|Cookie 和站点数据)$/u })
    ).toHaveAccessibleDescription(/sign you out|退出登录/u);
    const range = clear.getByRole('combobox', { name: /^(Time range|时间范围)$/u });
    await range.click();
    await page.getByRole('option', { name: /^(Last 24 hours|最近 24 小时)$/u }).click();
    await page.screenshot({
      path: testInfo.outputPath('browser-clear-data.png'),
      animations: 'disabled'
    });
    await clear.getByRole('button', { name: /^(Clear browsing data|清除浏览数据)$/u }).click();
    await expect(clear).toBeHidden();
    await expect(address).toHaveValue(`${origin}/relay`);

    await commands.click();
    await page.getByRole('menuitem', { name: /^(Browsing history|浏览历史)$/u }).click();
    const historyDialog = page.getByRole('dialog', { name: /^(Browsing history|浏览历史)$/u });
    const search = historyDialog.getByRole('textbox', {
      name: /^(Search titles and URLs|搜索标题或网址)$/u
    });
    await expect(search).toBeFocused();
    const history = historyDialog.getByRole('button', {
      name: `Relay fixture ${origin}/relay`,
      exact: true
    });
    await expect(history).toBeVisible();
    await expect(historyDialog.getByText(/Active persistent profile|当前持久资料/u)).toBeVisible();
    await expect(history).toContainText(`${origin}/relay`);
    const longUrl = historyDialog.getByText(longHistoryUrl, { exact: true });
    await expect(longUrl).toBeVisible();
    expect(
      await longUrl.evaluate((element) => {
        const text = document.createRange();
        text.selectNodeContents(element);
        const style = getComputedStyle(element);
        return {
          clipped: element.scrollWidth > element.clientWidth,
          lines: new Set(Array.from(text.getClientRects(), (rect) => rect.top)).size,
          overflow: style.textOverflow
        };
      })
    ).toEqual({ clipped: true, lines: 1, overflow: 'ellipsis' });
    await expect(historyDialog.getByText('false', { exact: true })).toHaveCount(0);
    await expect(canvas).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('browser-history.png'),
      animations: 'disabled'
    });
    await test.step('Filter by a local day using the MAR calendar', async () => {
      await historyDialog.getByRole('button', { name: /^(Filter by date|按日期筛选)$/u }).click();
      const through = historyDialog.getByRole('textbox', { name: /^(Through|结束日期)$/u });
      const calendar = historyDialog.getByRole('dialog', { name: /^(Calendar|日历)$/u });
      const confirm = calendar.getByRole('button', { name: /^(Confirm|确定)$/u });
      const day = await page.evaluate(() => {
        const now = new Date();
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      });
      await through.click();
      await expect(calendar).toBeVisible();
      await expect(calendar.locator('input[type=time]')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath('browser-history-calendar.png') });
      await calendar.getByRole('button', { name: day, exact: true }).click();
      await confirm.click();
      await expect(calendar).toBeHidden();
      await expect(through).toHaveValue(day);
      await expect(history).toBeVisible();
      await through.fill('2000-01-01');
      await through.press('Enter');
      await expect(history).toHaveCount(0);
      await expect(
        historyDialog.getByText(/No matching browsing history|没有匹配的浏览历史/u)
      ).toBeVisible();
      await through
        .locator('..')
        .getByRole('button', { name: /^(Clear|清空)$/u })
        .click();
      await expect(history).toBeVisible();
    });
    const outsideMatch = historyDialog.getByRole('button', { name: /^ICE fixture/u }).first();
    await expect(outsideMatch).toBeVisible();
    await search.fill('Relay fixture');
    await expect(outsideMatch).toHaveCount(0);
    await expect(history).toBeVisible();
    const row = history.locator('..');
    const selectEntry = row.getByRole('checkbox');
    await selectEntry.check();
    await historyDialog.getByRole('button', { name: /^(Delete selected|删除所选)$/u }).click();
    const confirmation = page.getByRole('dialog', {
      name: /^(Delete browsing history|删除浏览历史)$/u
    });
    const cancelDeletion = confirmation.getByRole('button', { name: /^(Cancel|取消)$/u });
    await expect(cancelDeletion).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(confirmation).toBeHidden();
    await expect(search).toHaveValue('Relay fixture');
    await expect(selectEntry).toBeChecked();
    await row.getByRole('button', { name: /History actions for|历史记录操作/u }).click();
    await page.getByRole('menuitem', { name: /Remove from history|从历史记录中移除/u }).click();
    await confirmation.getByRole('button', { name: /^(Delete|删除)$/u }).click();
    await expect(confirmation).toBeHidden();
    await expect(history).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(historyDialog).toBeHidden();
    await expect(address).toHaveValue(`${origin}/relay`);
    await address.fill(origin);
    await expect(suggestions.getByText(longHistoryUrl, { exact: true })).toBeVisible();
    await expect(relaySuggestion).toHaveCount(0);
    await address.press('Escape');
    await expect(suggestions).toBeHidden();
    await commands.click();
    await page.getByRole('menuitem', { name: /^(Browser settings|浏览器设置)$/u }).click();
    await expect(
      page.getByRole('heading', { name: /^(Browser settings|浏览器设置)$/u })
    ).toBeVisible();
    await expect(page.getByRole('combobox', { name: /^(Web links|网页链接)$/u })).toBeVisible();
    await expect(page.getByRole('button', { name: /Back to browser|返回浏览器/u })).toHaveCount(0);
    await test.step('Save the account cache cleanup interval for the next browser open', async () => {
      const endpoint = '/api/auth/preferences/browser-settings';
      const settings = page.getByRole('region', { name: /^(Browser settings|浏览器设置)$/u });
      const interval = settings.getByRole('spinbutton', {
        name: /Cleanup interval \(days\)|清理间隔（天）/u
      });
      const save = settings.getByRole('button', { name: /^(Save|保存)$/u });
      await expect(
        page.getByText(/next time you open the Workspace browser|下次打开工作区浏览器时自动生效/u)
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: /Sync browser settings|同步浏览器设置/u })
      ).toHaveCount(0);
      await expect(interval).toHaveValue('30');
      await interval.fill('7');
      await save.click();
      await expect(
        page
          .locator('.mar-message--success')
          .filter({ hasText: /Saved to your account|已保存到账号/u })
      ).toBeVisible();
      const account = await page.request.get(endpoint);
      expect(await account.json()).toMatchObject({ cacheCleanupDays: 7 });
      await expect(interval).toHaveValue('7');
    });
    await page.screenshot({
      path: testInfo.outputPath('browser-personal-settings.png'),
      animations: 'disabled'
    });
    await page.getByRole('button', { name: /^(Back to source|返回来源)$/u }).click();
    await expect(address).toHaveValue(`${origin}/relay`);
    await expectViewportFits();
    await commands.click();
    await page.getByRole('menuitem', { name: /^(Browser settings|浏览器设置)$/u }).click();
    await page.getByRole('button', { name: /^(Work|工作)$/u }).click();
    await expect(address).toHaveValue(`${origin}/relay`);

    const keyboard = page.locator('[data-node-browser-input]');
    // On both returns the address can precede the current viewport's first painted picture.
    async function focusRemoteKeyboard() {
      await expectViewportFits();
      await keyboard.focus();
      await expect(keyboard).toBeFocused();
    }
    await focusRemoteKeyboard();
    await keyboard.press('Alt+Shift+w');
    await expect(browserTab).toBeVisible();
    await keyboard.press('ArrowRight');
    await expect.poll(() => requests.filter((path) => path === '/key-next').length).toBe(1);
    await keyboard.press('Alt+w');
    await expect(browserTab).toHaveCount(0);
    await openWorkspaceBrowser();
    await expect(address).toHaveValue(`${origin}/relay`);
    await focusRemoteKeyboard();
    await keyboard.press('ArrowRight');
    await expect.poll(() => requests.filter((path) => path === '/key-next').length).toBe(2);
    expect(requests).not.toContain('/unexpected-close');

    await test.step('Release a remote key even when its modifiers were released first', async () => {
      await keyboard.focus();
      await expect(keyboard).toBeFocused();
      await page.keyboard.down('Control');
      await page.keyboard.down('Shift');
      // Both letter events have physical code KeyY, but different key values.
      await page.keyboard.down('Y');
      try {
        await expect
          .poll(() => requests.filter((path) => path.startsWith('/key-press?')))
          .toEqual(['/key-press?key=Y&altKey=false&ctrlKey=true&shiftKey=true']);
      } finally {
        await page.keyboard.up('Shift');
        await page.keyboard.up('Control');
        await page.keyboard.up('y');
      }
      await expect
        .poll(() => requests.filter((path) => path.startsWith('/key-release?')))
        .toEqual(['/key-release?key=Y&altKey=false&ctrlKey=false&shiftKey=false']);
    });

    const aside = page.locator('.workspace-aside');
    await aside.getByRole('tab', { name: /^(Files|文件)$/u }).click();
    await aside
      .getByRole('treeitem', { name: 'workspace-preview.html' })
      .click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^(Preview|预览)$/u }).click();
    await expect(aside.getByRole('tab', { name: 'Workspace preview fixture' })).toBeVisible();
    await expect(
      aside.frameLocator('.html-preview-frame').frameLocator('iframe').getByText('Workspace HTML')
    ).toBeVisible();
    await expect(browserTab).toBeVisible();
    const touch = await page.context().newCDPSession(page);
    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await page.setViewportSize({ width: 390, height: 750 });
    await openWorkspaceBrowser();
    // The sandboxed HTML preview owns an Aside tab, not a Chromium page.
    await expect(tabRow.getByRole('tab')).toHaveCount(2);
    await newWebTab.click();
    await blankAddress.fill(`${origin}/touch`);
    await blankAddress.press('Enter');
    await expect(address).toHaveValue(`${origin}/touch`);
    await expect.poll(() => requests.includes('/touch')).toBe(true);
    await expectViewportFits();
    expect(remoteViewport?.narrow).toBe(true);
    const narrowTabs = tabRow.getByRole('tab');
    await expect(narrowTabs).toHaveCount(3);
    // The strip can overflow at three pages; each focused tab must scroll fully into view.
    const selectedTab = tabRow.locator('[role="tab"][aria-selected="true"]');
    await expect(selectedTab).toBeInViewport({ ratio: 0.99 });
    await selectedTab.press('Home');
    for (const [index, tab] of (await narrowTabs.all()).entries()) {
      if (index > 0) await page.keyboard.press('ArrowRight');
      await expect(tab).toBeFocused();
      await expect(tab).toBeInViewport({ ratio: 0.99 });
    }
    await expect(address).toHaveValue(`${origin}/touch`);
    await expect(newWebTab).toBeInViewport({ ratio: 0.99 });
    await captureBrowserChrome('browser-chrome-tabs-mobile.png');
    await test.step('Reveal focused tabs in the overflowing strip and restore focus on close', async () => {
      await newWebTab.click();
      await expect(narrowTabs).toHaveCount(4);
      const newest = narrowTabs.last();
      await expect(newest).toHaveAttribute('aria-selected', 'true');
      await checkBlankAddressSizing('browser-blank-address-mobile.png');
      await newest.press('Home');
      await expect(narrowTabs.first()).toBeFocused();
      await expect(narrowTabs.first()).toBeInViewport({ ratio: 0.99 });
      await expect(newest).toHaveAttribute('aria-selected', 'true');
      await page.keyboard.press('End');
      await expect(newest).toBeFocused();
      await expect(newest).toBeInViewport({ ratio: 0.99 });
      await newest
        .locator('..')
        .getByRole('button', { name: /^(Close Blank|关闭\s*空白页)$/u })
        .press('Enter');
      await expect(narrowTabs).toHaveCount(3);
      await expect(narrowTabs.last()).toBeFocused();
      await expect(address).toHaveValue(`${origin}/touch`);
    });
    const touchInput = page.getByRole('button', { name: /^(Page keyboard mode|网页键盘模式)$/u });
    const pageActions = page.getByRole('group', { name: /^(Remote page actions|远端网页操作)$/u });
    const copySelection = pageActions.getByRole('button', {
      name: /^(Copy selected text|复制网页所选文本)$/u
    });
    const pasteText = pageActions.getByRole('button', {
      name: /^(Paste plain text|粘贴纯文本)$/u
    });
    const performanceAction = pageActions.getByRole('button', {
      name: /^(Browser streaming performance|浏览器投屏性能)$/u
    });
    const collapseActions = pageActions.getByRole('button', {
      name: /^(Collapse page actions|收起网页操作)$/u
    });
    const expandActions = pageActions.getByRole('button', {
      name: /^(Expand page actions|展开网页操作)$/u
    });
    for (const action of [touchInput, copySelection, pasteText, performanceAction, collapseActions])
      await expect(action).toBeVisible();
    const expandedActions = (await pageActions.boundingBox())!;
    const firstAction = (await touchInput.boundingBox())!;
    const toggleAction = (await collapseActions.boundingBox())!;
    expect(firstAction.width).toBe(36);
    expect(firstAction.height).toBe(36);
    expect(firstAction.x - expandedActions.x).toBeCloseTo(
      expandedActions.x + expandedActions.width - (toggleAction.x + toggleAction.width),
      1
    );
    await pageActions.screenshot({
      path: testInfo.outputPath('browser-floating-actions-expanded.png')
    });
    await collapseActions.click();
    await expect(expandActions).toHaveAttribute('aria-expanded', 'false');
    await expect(pageActions.getByRole('button')).toHaveCount(1);
    await expect.poll(async () => (await pageActions.boundingBox())!.width).toBeLessThan(50);
    await pageActions.screenshot({
      path: testInfo.outputPath('browser-floating-actions-collapsed.png')
    });
    await expandActions.press('Enter');
    await expect(collapseActions).toHaveAttribute('aria-expanded', 'true');
    await performanceAction.press('Enter');
    const performanceSurface = page.locator('.browser-performance');
    await expect(performanceSurface).toBeVisible();
    const qualityPreference = performanceSurface.getByRole('combobox', {
      name: /^(Picture quality preference|画质偏好)$/u
    });
    await page.keyboard.press('Tab');
    await expect(qualityPreference).toBeFocused();
    await qualityPreference.press('Enter');
    await expect(page.getByRole('option')).toHaveText([
      /^(Automatic|自动)$/u,
      /^(Low|低)$/u,
      /^(Medium|中)$/u,
      /^(High|高)$/u
    ]);
    await page.getByRole('option', { name: /^(Low|低)$/u, exact: true }).click();
    await expect(performanceSurface.locator('dd').filter({ hasText: /^(Low|低)$/u })).toBeVisible();
    await qualityPreference.press('Enter');
    await page.getByRole('option', { name: /^(Automatic|自动)$/u, exact: true }).click();
    await expect(qualityPreference).toHaveText(/^(Automatic|自动)$/u);
    await expect(qualityPreference).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(collapseActions).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(performanceSurface).toBeHidden();
    await expandActions.press('Enter');
    await expect(performanceAction).toHaveAttribute('aria-expanded', 'false');
    await address.fill(`${origin}/touch?query=${'long-address'.repeat(20)}`);
    const toolbar = page.locator('.node-browser-toolbar');
    const toolbarDownloads = toolbar.getByRole('button', { name: /^(Downloads|下载)$/u });
    const toolbarCommands = toolbar.getByRole('button', {
      name: /^(Browser commands|浏览器命令)$/u
    });
    await expect(
      toolbar.getByRole('button', { name: /^(Bookmark this page|添加书签)$/u })
    ).toBeVisible();
    await expect(toolbarDownloads).toBeVisible();
    expect((await toolbarDownloads.boundingBox())!.x).toBeLessThan(
      (await toolbarCommands.boundingBox())!.x
    );
    await expect
      .poll(() =>
        toolbar.evaluate((element) => {
          const row = element.getBoundingClientRect();
          const controls = [...element.querySelectorAll('button, a[href], input')]
            .map((control) => control.getBoundingClientRect())
            .filter(({ width, height }) => width > 0 && height > 0);
          return (
            controls.length === 8 &&
            controls.every(
              (rect) =>
                Math.abs(rect.y + rect.height / 2 - (row.y + row.height / 2)) < 2 &&
                rect.left >= row.left &&
                rect.right <= row.right
            )
          );
        })
      )
      .toBe(true);
    await page.screenshot({
      path: testInfo.outputPath('browser-toolbar-mobile.png'),
      animations: 'disabled'
    });
    const beforeInvalid = await canvas.boundingBox();
    await address.fill('ftp://example.test');
    await address.press('Enter');
    const invalidNotice = page
      .locator('.node-browser-body')
      .getByRole('alert')
      .filter({
        hasText: /valid HTTP or HTTPS|有效的 HTTP 或 HTTPS/u
      });
    await expect(invalidNotice).toBeVisible();
    await expect(address).toHaveAttribute('aria-invalid', 'true');
    expect(await canvas.boundingBox()).toEqual(beforeInvalid);
    await invalidNotice.getByRole('button').click();
    await address.fill(`${origin}/touch`);
    const field = await canvasPoint(0.32, 0.12);
    const touchAt = (
      type: 'touchStart' | 'touchMove' | 'touchEnd',
      point?: { x: number; y: number }
    ) => touch.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
    // Model a touch that starts in letterboxing: implicit capture must not clamp a new gesture.
    await canvas.evaluate((element) => {
      const pointerId = 123;
      const bounds = element.getBoundingClientRect();
      Object.defineProperty(element, 'hasPointerCapture', {
        configurable: true,
        value: () => true
      });
      try {
        element.dispatchEvent(
          new PointerEvent('pointerdown', {
            pointerId,
            pointerType: 'touch',
            isPrimary: true,
            clientX: bounds.left - 5,
            clientY: bounds.top + bounds.height / 2
          })
        );
        element.dispatchEvent(
          new PointerEvent('pointerup', { pointerId, pointerType: 'touch', isPrimary: true })
        );
      } finally {
        Reflect.deleteProperty(element, 'hasPointerCapture');
      }
    });
    await touchAt('touchStart', field);
    await touchAt('touchEnd');
    await touchInput.click();
    await expect(page.locator('[data-node-browser-input]')).toBeFocused();
    await page.keyboard.insertText('你好');
    await expect
      .poll(() => requests.includes(`/typed?text=${encodeURIComponent('你好')}`))
      .toBe(true);
    expect(requests).not.toContain('/touch-edge');
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.keyboard.press('Control+a');
    const beforeCopy = await canvas.boundingBox();
    await copySelection.click();
    const copied = page
      .locator('.node-browser-body')
      .getByRole('status')
      .filter({
        hasText: /^(Text copied|已复制文本)$/u
      });
    await expect(copied).toBeVisible();
    expect(await canvas.boundingBox()).toEqual(beforeCopy);
    // Measure the placement owner, not the message translated during its entrance animation.
    const noticeBounds = await page
      .locator('.node-browser-body > .mar-feedback-stack--local')
      .boundingBox();
    expect(noticeBounds!.y - beforeCopy!.y).toBeCloseTo(8, 0);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('你好');
    await expect(copied).toBeHidden({ timeout: 8_000 });
    await touchInput.click();
    await page.evaluate(() => navigator.clipboard.writeText('已粘贴'));
    await page.keyboard.press('Control+v');
    await expect
      .poll(() => requests.includes(`/typed?text=${encodeURIComponent('已粘贴')}`))
      .toBe(true);
    await expect(touchInput).toHaveAttribute('aria-pressed', 'true');
    await touchInput.click();
    await expect(page.locator('[data-node-browser-input]')).not.toBeFocused();
    await touchAt('touchStart', await canvasPoint(0.126, 0.64));
    await touchAt('touchMove', await canvasPoint(0.72, 0.64));
    await touchAt('touchEnd');
    await expect
      .poll(() => requests.some((path) => /^\/slider\?value=(?:[7-9]\d|100)$/u.test(path)))
      .toBe(true);
    expect(requests).not.toContain('/touch-scrolled');
    await touchAt('touchStart', await canvasPoint(0.6, 0.82));
    await touchAt('touchMove', await canvasPoint(0.6, 0.55));
    await touchAt('touchEnd');
    await expect.poll(() => requests.includes('/touch-scrolled')).toBe(true);

    const draftRequest = `/draft?text=${encodeURIComponent('已粘贴')}`;
    async function tapDraftCheck(): Promise<void> {
      await touchAt('touchStart', await canvasPoint(0.845, 0.12));
      await touchAt('touchEnd');
    }
    const beforeRotation = (await canvas.boundingBox())!;
    await page.setViewportSize({ width: 750, height: 390 });
    await expect
      .poll(async () => (await canvas.boundingBox())?.width ?? 0)
      .toBeGreaterThan(beforeRotation.width);
    await expectViewportFits();
    expect(remoteViewport?.narrow).toBe(false);
    await tapDraftCheck();
    await expect.poll(() => requests.filter((path) => path === draftRequest).length).toBe(1);
    const workspaceURL = page.url();
    await page.goBack();
    await expect(aside).toBeHidden();
    await expect(page).toHaveURL(workspaceURL);
    await openWorkspaceBrowser();
    await expect(address).toHaveValue(`${origin}/touch`);
    await expect(canvas).toBeVisible();
    await tapDraftCheck();
    await expect.poll(() => requests.filter((path) => path === draftRequest).length).toBe(2);

    await performanceInfo.click();
    await expect(performancePanel).toBeVisible();
    await performanceInfo.press('Escape');
    await expect(performancePanel).toBeHidden();
    await expect(canvas).toBeVisible();

    await touchInput.click();
    const remoteInput = page.locator('[data-node-browser-input]');
    await expect(remoteInput).toBeFocused();
    await page.keyboard.down('Escape');
    await expect(remoteInput).not.toBeFocused();
    await expect(canvas).toBeVisible();
    await page.keyboard.down('Escape');
    await page.keyboard.up('Escape');
    await expect(canvas).toBeVisible();
    await tapDraftCheck();
    await expect.poll(() => requests.filter((path) => path === draftRequest).length).toBe(3);
    await page.keyboard.press('Escape');
    await expect(aside).toBeHidden();
    await expect(page).toHaveURL(workspaceURL);
    expect(requests.filter((path) => path === '/touch')).toHaveLength(1);

    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await touch.detach();
    await page.setViewportSize({ width: 1600, height: 900 });
    await openWorkspaceBrowser();
    await expect(address).toHaveValue(`${origin}/touch`);
    // The address can be projected before desktop reattachment has drawn its resized view.
    await expectViewportFits();
    const runs = join(directory, 'browser', 'runs');
    const runningBrowsers = async () =>
      (await readdir(runs)).filter((name) => name.startsWith('browser-'));
    expect(await runningBrowsers()).toHaveLength(1);
    await address.fill(`${origin}/pending-headers?close`);
    await address.press('Enter');
    await expect.poll(() => requests.includes('/pending-headers?close')).toBe(true);
    await page.getByRole('button', { name: /^(Browser commands|浏览器命令)$/u }).click();
    await page.getByRole('menuitem', { name: /^(Close browser|关闭浏览器)$/u }).click();
    await expect(browserTab).toHaveCount(0);
    await expect.poll(runningBrowsers).toEqual([]);
  } finally {
    try {
      // Release held responses even if a regression blocks attachment disposal.
      site.closeAllConnections();
      await connector?.stop();
      if (headers) {
        await resetAdminPassword(
          page.request,
          await currentAdminHeaders(page.request, password),
          password
        );
      }
    } finally {
      site.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
}
