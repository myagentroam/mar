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
  assert.equal(palette({ ...safe, chrome: 'url(x)' }), undefined);
});
import { isMarCertificate } from '../src/main/policy.ts';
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
