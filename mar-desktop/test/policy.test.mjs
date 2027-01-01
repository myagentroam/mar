import test from 'node:test';
import assert from 'node:assert/strict';
import { serverRoot, serverAddress, inside, restoreBounds } from '../src/main/policy.ts';
test('only approved server origins and path segments stay in scope', () => {
  for (const input of [
    'https://u:p@server',
    'file:///tmp',
    'https://server/?token=x',
    'https://server/#part'
  ])
    assert.equal(serverAddress(input), undefined);
  assert.equal(serverAddress('http://127.0.0.1:8899'), 'http://127.0.0.1:8899/');
  const s = serverAddress('https://mar.example/team/');
  assert.ok(inside(s, 'https://mar.example/team/console'));
  for (const target of [
    'https://mar.example/teammate',
    'https://mar.example.evil/team',
    'https://mar.example/team/../other',
    'about:blank',
    'file:///'
  ])
    assert.equal(inside(s, target), false);
});
test('unplugged display cannot trap a window', () => {
  const work = { x: 0, y: 0, width: 1024, height: 768 };
  assert.deepEqual(restoreBounds({ ...work, x: -2000, width: 1800 }, [work]), work);
});
import { palette, workbench } from '../src/main/policy.ts';
test('preview, login and foreign documents cannot own frame appearance', () => {
  const server = 'https://host/console';
  assert.ok(workbench(server, server));
  for (const url of [
    server + '?standaloneFile=1',
    'https://host/apps/x',
    'https://idp/console',
    'https://host/share/a'
  ])
    assert.equal(workbench(server, url), false);
  const safe = {
    page: '#ffffff',
    chrome: '#345678',
    text: '#222222',
    accent: '#987654',
    panel: '#eeeeee',
    dark: false
  };
  assert.deepEqual(palette({ ...safe, url: 'x' }), safe);
  const ui = {
    '--mar-ui-overlay-scrim': '#22112288',
    '--mar-ui-primary-button-border': '#00000000',
    '--mar-ui-control-focus': '#aa7755'
  };
  assert.deepEqual(
    palette({
      ...safe,
      ui: { ...ui, '--mar-ui-text-muted': 'url(x)', '--mar-ui-font-size-body': '#123456' }
    }),
    { ...safe, ui }
  );
  assert.equal(palette({ ...safe, chrome: 'url(x)' }), undefined);
});
import { browserDocument, isMarCertificate } from '../src/main/policy.ts';
test('HTTP works and trust is limited to the selected TLS host and port', () => {
  assert.equal(serverAddress('http://intranet:3000'), 'http://intranet:3000/');
  const address = 'https://private:444/console';
  assert.ok(isMarCertificate(address, 'https://private:444/api'));
  assert.ok(isMarCertificate(address, 'wss://private:444/ws'));
  for (const url of [
    'https://private',
    'https://idp:444',
    'https://private.evil:444',
    'http://private:444'
  ])
    assert.equal(isMarCertificate(address, url), false);
});

test('entry aliases share a profile but distinct mount paths do not', () => {
  const root = 'https://example.org/team/';
  for (const suffix of ['', 'console', 'console/', 'index.html', 'index.html/']) {
    assert.equal(serverRoot(root + suffix).href, root);
    assert.ok(workbench(root + suffix, root + suffix));
  }
  assert.notEqual(serverRoot('https://example.org/team2/console').href, root);
});
import { browserPreview } from '../src/main/policy.ts';
test('only explicit same-server rendered links open in the system browser', () => {
  const base = 'https://server/console';
  const link = base + '?standaloneFile=1&markdownPreview=1#preview=' + 'a'.repeat(64);
  assert.ok(browserPreview(base, link));
  assert.ok(
    browserPreview(
      base,
      'https://server/api/nodes/n/workspaces/w/html-preview/a.html?__mar_preview=' + 'b'.repeat(64)
    )
  );
  for (const invalid of [
    link.split('#')[0],
    link.replace('server', 'other'),
    link.replace('markdownPreview', 'write'),
    link.replace('console', 'share/a'),
    link.replace('https:', 'file:')
  ])
    assert.equal(browserPreview(base, invalid), false);
});

import { clipboardPage, effectiveZoom, mainMinimum } from '../src/main/policy.ts';

test('clipboard routes distinguish the workbench, file editors and remote control from previews', () => {
  const url = 'https://host/mar/console';
  const file = url + '?standaloneFile=1&nodeId=n&workspaceId=w&path=a';
  assert.equal(clipboardPage(url, url), 'main');
  assert.equal(clipboardPage(url, file), 'file');
  assert.equal(clipboardPage(url, url + '?remoteDesktop=1&nodeId=n'), 'remote');
  assert.equal(clipboardPage(url, file + '&htmlPreview=1'), 'html');
  for (const other of [
    file + '&markdownPreview=1',
    url + '?standaloneFile=1',
    url + '?fencePreview=1',
    url + '?share=1',
    'https://host/console',
    'https://other/mar/console',
    'https://host/mar/api/file'
  ])
    assert.equal(clipboardPage(url, other), undefined);
});

test('only workbench bounds use the desktop minimum, clipped to the available display', () => {
  const area = { x: 0, y: 0, width: 1360, height: 860 };
  const old = { x: 0, y: 0, width: 520, height: 430 };
  assert.deepEqual(restoreBounds(old, [area]), old);
  assert.deepEqual(restoreBounds(old, [area], mainMinimum), { ...old, width: 800, height: 600 });
  const small = { ...area, width: 720, height: 510 };
  assert.deepEqual(restoreBounds(old, [small], mainMinimum), small);
  assert.equal(effectiveZoom(150, 1360), 150);
  assert.equal(effectiveZoom(150, 800), 100);
  assert.equal(effectiveZoom(100, 720), 90);
  assert.equal(effectiveZoom(80, 1360), 80);
});

import { EventEmitter } from 'node:events';
import { restoreMaximized } from '../src/main/restore-maximized.ts';
test('maximized restoration waits for a matching frame and releases stalled or closed windows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  function windowFixture(failSubscription = false, workbench = false) {
    const calls = [];
    let paint;
    let closed = false;
    let size = workbench && !failSubscription ? [1453, 865] : [1920, 1032];
    const win = Object.assign(new EventEmitter(), {
      webContents: {
        ipc: new EventEmitter(),
        mainFrame: {},
        send(channel) {
          assert.equal(channel, 'desktop:restore');
        },
        beginFrameSubscription(dirty, callback) {
          if (failSubscription) throw new Error('Frame capture unavailable');
          assert.equal(dirty, false);
          paint = callback;
        },
        endFrameSubscription() {
          calls.push('end');
        },
        isDestroyed: () => closed
      },
      setOpacity: (value) => calls.push(value),
      isDestroyed: () => closed,
      isVisible: () => false,
      show() {
        win.emit('show');
      },
      maximize: () => calls.push('maximize'),
      isMaximized() {
        assert.equal(closed, false);
        return true;
      },
      getContentSize: () => size
    });
    const placement = restoreMaximized(
      win,
      () => 2,
      workbench,
      () => size[0] >= 1920 && size[1] >= 1032
    );
    // The first navigation must never start in the saved normal-size viewport.
    if (workbench) assert.deepEqual(calls, [0, 'maximize']);
    else {
      assert.deepEqual(calls, [0]);
      win.emit('show');
    }
    return {
      calls,
      placement,
      layout(width, height, senderFrame = win.webContents.mainFrame) {
        win.webContents.ipc.emit('desktop:painted', { senderFrame }, width, height);
      },
      resize(width, height) {
        size = [width, height];
        win.emit('resize');
      },
      paint: (width, height) => paint({ getSize: () => ({ width, height }) }),
      close() {
        closed = true;
        win.emit('closed');
      }
    };
  }
  assert.deepEqual(windowFixture(true).calls, [0, 'maximize', 1]);
  const withoutCapture = windowFixture(true, true);
  assert.deepEqual(withoutCapture.calls, [0, 'maximize']);
  withoutCapture.layout();
  withoutCapture.layout(3840, 2064);
  assert.deepEqual(withoutCapture.calls, [0, 'maximize', 1]);
  // The compositor can already cover the monitor while the page still uses its normal bounds.
  const main = windowFixture(false, true);
  let navigated = false;
  main.placement.then(() => {
    navigated = true;
  });
  await Promise.resolve();
  assert.equal(navigated, false);
  main.resize(1920, 865);
  await Promise.resolve();
  assert.equal(navigated, false);
  main.resize(1920, 1032);
  await Promise.resolve();
  assert.equal(navigated, true);
  main.layout(3840, 2064);
  t.mock.timers.tick(600);
  assert.deepEqual(main.calls, [0, 'maximize']);
  main.layout();
  main.layout(2916, 1730);
  main.layout(3840, 2064, {});
  assert.deepEqual(main.calls, [0, 'maximize']);
  main.layout(3840, 2064);
  assert.deepEqual(main.calls, [0, 'maximize', 1]);
  const resized = windowFixture(true, true);
  resized.layout();
  resized.resize(1600, 900);
  resized.layout(3840, 2064);
  assert.deepEqual(resized.calls, [0, 'maximize']);
  resized.layout(3200, 1800);
  assert.deepEqual(resized.calls, [0, 'maximize', 1]);
  // Native placement may time out. The document must still get its own paint gate.
  const late = windowFixture(false, true);
  let released = false;
  late.placement.then(() => {
    released = true;
  });
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.equal(released, true);
  assert.deepEqual(late.calls, [0, 'maximize']);
  late.resize(1920, 1032);
  late.layout();
  late.layout(3840, 2064);
  assert.deepEqual(late.calls, [0, 'maximize', 1]);
  const stalledMain = windowFixture(false, true);
  const closedMain = windowFixture(false, true);
  closedMain.close();
  t.mock.timers.tick(500);
  assert.deepEqual(stalledMain.calls, [0, 'maximize']);
  t.mock.timers.tick(2000);
  assert.deepEqual(stalledMain.calls, [0, 'maximize', 1]);
  assert.deepEqual(closedMain.calls, [0, 'maximize']);
  const visible = windowFixture();
  visible.paint(3132, 1970);
  visible.paint(3840, 1970);
  assert.deepEqual(visible.calls, [0, 'maximize']);
  visible.paint(3840, 2064);
  assert.deepEqual(visible.calls, [0, 'maximize', 1, 'end']);
  const stalled = windowFixture();
  const closed = windowFixture();
  closed.close();
  t.mock.timers.tick(1000);
  closed.paint(3840, 2064);
  stalled.paint(3840, 2064);
  assert.deepEqual(closed.calls, [0, 'maximize']);
  assert.deepEqual(stalled.calls, visible.calls);
});

test('public documents match path boundaries relative to the selected server', () => {
  // A deployment prefix may itself start with the public docs segment.
  const mounted = 'https://host/docs/team/console';
  assert.equal(browserDocument(mounted, 'https://host/docs/team'), false);
  assert.equal(browserDocument(mounted, mounted + '?standaloneFile=1'), false);
  assert.ok(browserDocument(mounted, 'https://host/docs/team/docs/en-US/guide'));
  assert.ok(
    browserDocument('https://host/docs/console', 'https://host/docs/deployment/node-installation')
  );
  const docsMount = 'https://host/docs/console';
  assert.ok(browserDocument(docsMount, 'https://host/docs/en-US/reference/commands'));
  for (const internal of [
    'console?share=123',
    'api/download',
    'index.html',
    'apps/example',
    'auth/login'
  ])
    assert.equal(browserDocument(docsMount, 'https://host/docs/' + internal), false);
  const server = 'https://host/team/console';
  assert.ok(browserDocument(server, 'https://host/docs/getting-started/overview'));
  for (const path of [
    'docs',
    'docs/',
    'docs/en-US/deployment/node-installation?q=a#b',
    'THIRD_PARTY_NOTICES.txt'
  ])
    assert.ok(browserDocument(server, 'https://host/team/' + path));
  for (const path of [
    'docs-old',
    'docs.html',
    'THIRD_PARTY_NOTICES.txt.bak',
    'apps/demo',
    'console?share=docs',
    'api/files/docs/a',
    'console?standaloneFile=1',
    'auth/login'
  ])
    assert.equal(browserDocument(server, 'https://host/team/' + path), false);
  for (const other of [
    'https://host/another/docs/',
    'https://user@host/team/docs/',
    'https://other/team/docs/',
    'about:blank'
  ])
    assert.equal(browserDocument(server, other), false);
});
