import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { EventEmitter } from 'node:events';

// Exercise the real coordinator and window map. Only the platform and its OS calls are fixtures.
test('shortcut grants cannot cross revocation, document replacement or a confirmed logout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = mkdtempSync(join(tmpdir(), 'desktop-grants-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = 'c009154b-a016-42ec-bcea-cdd9fcb23ace';
  const windows = [];
  const hotkeys = new Map();
  let attempts = 0,
    crash;
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  let confirm,
    occupied = false;
  class Child extends EventEmitter {
    webContents = new EventEmitter();
    visible = false;
    destroyed = false;
    constructor() {
      super();
      windows.push(this);
    }
    async loadURL() {}
    show() {
      this.visible = true;
    }
    hide() {
      this.visible = false;
    }
    focus() {}
    isFocused() {
      return this.visible;
    }
    isMinimized() {
      return false;
    }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
  }
  const result = await build({
    entryPoints: [join(import.meta.dirname, '../src/main/app-shortcuts.ts')],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    external: ['electron', './windows-keys.ts'],
    define: { 'process.platform': '"win32"' }
  });
  const module = { exports: {} };
  const { createRequire } = await import('node:module');
  const nativeRequire = createRequire(import.meta.url);
  const load = (name) =>
    name === 'electron'
      ? {
          app: { getPath: () => dir },
          BrowserWindow: Child
        }
      : name === './windows-keys.ts'
        ? {
            windowsKeys: (lost) => {
              crash = () => {
                hotkeys.clear();
                lost();
              };
              return {
                register(k, fn) {
                  attempts++;
                  if (occupied) return false;
                  hotkeys.set(k, fn);
                  return true;
                },
                unregister(k) {
                  hotkeys.delete(k);
                },
                dispose() {
                  hotkeys.clear();
                }
              };
            }
          }
        : nativeRequire(name);
  new Function('require', 'module', '__dirname', result.outputFiles[0].text)(load, module, dir);
  const host = module.exports.appShortcuts(
    async (details, signal) => {
      assert.deepEqual(details, {
        server: 'https://example.test/',
        account: 'sample',
        name: 'Notes',
        id,
        key
      });
      return confirm(signal);
    },
    () => {}
  );
  t.after(() => host.reset(true));
  const win = {
    isFocused: () => true,
    webContents: {
      isDestroyed: () => false,
      send() {},
      session: {
        fetch: async () => ({ ok: true, json: async () => ({ username: 'sample', userId: 7 }) })
      }
    }
  };
  const send = (r) => host.receive(win, 'https://example.test/console', r);
  const bind = () => send({ action: 'bind', account: '7', locked: false });
  const first = await bind();
  let owner = first.owner;
  const sync = (enabled, separate = true) =>
    send({
      action: 'sync',
      ready: true,
      owner,
      apps: [{ id, enabled, available: true, standalone: separate }]
    });
  const key = 'Ctrl+Alt+N';
  const save = () =>
    send({ action: 'save', owner, id, binding: { key, separate: true }, name: 'Notes' });
  await sync(true);
  confirm = () => false;
  assert.equal(await save(), 'denied');
  assert.equal(hotkeys.size, 0);
  let resolve, pendingSignal;
  confirm = (signal) =>
    new Promise((done) => {
      pendingSignal = signal;
      resolve = done;
    });
  const pending = save();
  await sync(true);
  assert.equal(pendingSignal?.aborted, false);
  await sync(false);
  assert.equal(pendingSignal.aborted, true);
  await sync(true);
  resolve(true);
  assert.equal(await pending, 'failed');
  assert.equal(hotkeys.size, 0);
  const changed = save();
  await sync(true, false);
  assert.equal(pendingSignal.aborted, true);
  await sync(true, true);
  resolve(true);
  assert.equal(await changed, 'failed');
  confirm = (signal) => new Promise((done) => signal.addEventListener('abort', () => done(false)));
  const locked = save();
  host.pause('lock', true);
  host.pause('lock', false);
  assert.equal(await locked, 'failed');
  const disconnected = save();
  await send({ action: 'sync', ready: false, owner, apps: [] });
  assert.equal(await disconnected, 'failed');
  await sync(true);
  const replaced = save();
  host.reset(false);
  assert.equal(await replaced, 'failed');
  owner = (await bind()).owner;
  await sync(true);
  confirm = () => true;
  assert.equal(await save(), 'ok');

  const blocked = join(dir, 'app-shortcuts.json.tmp');
  mkdirSync(blocked);
  try {
    occupied = true;
    host.pause('lock', true);
    host.pause('lock', false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await send({ action: 'retry', owner, id }), 'busy');
    occupied = false;
    assert.equal(await send({ action: 'retry', owner, id }), 'ok');
    assert.equal(await send({ action: 'retry', owner, id: 'missing' }), 'failed');
  } finally {
    rmSync(blocked, { recursive: true });
  }
  occupied = true;
  crash();
  await advance(1000);
  assert.equal(hotkeys.size, 0);
  const afterFirst = attempts;
  await advance(1999);
  assert.equal(attempts, afterFirst);
  occupied = false;
  await advance(1);
  assert.ok(hotkeys.has(key), 'restores after the first recovery attempt failed');
  const stable = attempts;
  await advance(60000);
  assert.equal(attempts, stable);
  occupied = true;
  host.pause('remote', true);
  host.pause('remote', false);
  await advance(0);
  await sync(false);
  const revoked = attempts;
  occupied = false;
  await advance(60000);
  assert.equal(attempts, revoked);
  assert.equal(hotkeys.size, 0);
  await sync(true);
  await advance(0);
  const fire = hotkeys.get(key);
  fire();
  fire();
  assert.equal(windows.length, 1);
  const child = windows[0];
  child.emit('ready-to-show');
  assert.ok(child.visible);
  host.reset(false);
  assert.equal(await sync(true), 'stale');
  await send({ action: 'bind', account: '', locked: true });
  assert.ok(!child.visible && !child.destroyed);
  fire();
  assert.equal(child.visible, false);
  const second = await bind();
  assert.notEqual(first.owner, second.owner);
  assert.deepEqual(second.windows, [id]);
  assert.equal(await sync(true), 'failed');
  owner = second.owner;
  await sync(true);
  host.pause('lock', true);
  host.pause('remote', true);
  host.pause('lock', false);
  assert.equal(hotkeys.size, 0);
  host.pause('remote', false);
  await new Promise((resolve) => setImmediate(resolve));
  hotkeys.get(key)();
  assert.ok(child.visible);
  await sync(false);
  assert.ok(child.destroyed);
  await sync(true);
  await new Promise((done) => setImmediate(done));
  hotkeys.get(key)();
  const loading = windows.at(-1);
  await sync(false);
  loading.emit('ready-to-show');
  assert.ok(loading.destroyed && !loading.visible);
  await sync(true);
  await new Promise((done) => setImmediate(done));
  hotkeys.get(key)();
  const obsolete = windows.at(-1);
  await sync(true, false);
  obsolete.emit('ready-to-show');
  assert.ok(
    obsolete.destroyed && !obsolete.visible,
    'a removed standalone entry must not finish opening'
  );
  await sync(true);
  await new Promise((done) => setImmediate(done));
  hotkeys.get(key)();
  const cancelled = windows.at(-1);
  const clear = () => send({ action: 'save', owner, id, binding: null, name: 'Notes' });
  assert.equal(await clear(), 'ok');
  cancelled.emit('ready-to-show');
  assert.ok(cancelled.destroyed && !cancelled.visible, 'clearing before paint cancels opening');
  assert.equal(await save(), 'ok');
  hotkeys.get(key)();
  const final = windows.at(-1);
  final.emit('ready-to-show');
  final.hide();
  occupied = true;
  host.pause('remote', true);
  host.pause('remote', false);
  await advance(0);
  assert.equal(await clear(), 'ok');
  const cleared = attempts;
  occupied = false;
  await advance(60000);
  assert.equal(attempts, cleared);
  assert.ok(!final.destroyed);
  assert.equal(await send({ action: 'show', id, owner }), 'ok');
  assert.ok(final.visible);
  await send({ action: 'bind', account: '', locked: false });
  assert.ok(final.destroyed);
  assert.equal(hotkeys.size, 0);
});
