import { buildKeys } from '../scripts/build-keys.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appKeyStore, appKeys, validBinding } from '../src/main/app-keys.ts';
import { windowsTools } from '../src/main/windows-tools.ts';

test('Windows helpers resolve outside the packaged archive without rewriting development paths', () => {
  const root = String.raw`C:\MAR Desktop\resources`;
  assert.equal(windowsTools(root + '\\app.asar\\dist'), root + '\\app.asar.unpacked\\dist');
  const dev = root + '\\app.asar.dev\\dist';
  assert.equal(windowsTools(dev), dev);
});

test('accepts browser combinations and number keys without admitting malformed chords', () => {
  for (const key of ['Ctrl+Shift+T', 'Ctrl+Shift+5'])
    assert.ok(validBinding({ key, separate: true }));
  assert.ok(!validBinding({ key: 'Ctrl+Shift+55', separate: true }));
});
test('a staged key cannot run and failed persistence keeps the previous registration', async () => {
  const keys = new Map(),
    calls = [];
  const registry = appKeys(
    {
      register(k, fn) {
        if (keys.has(k)) return false;
        keys.set(k, fn);
        return true;
      },
      unregister: (k) => keys.delete(k)
    },
    (id) => calls.push(id)
  );
  const old = new Map([['notes', 'Ctrl+Alt+N']]);
  await registry.sync(old);
  assert.equal(
    await registry.commit('notes', 'Ctrl+Alt+M', () => {
      keys.get('Ctrl+Alt+M')();
      return false;
    }),
    'failed'
  );
  keys.get('Ctrl+Alt+N')();
  assert.deepEqual(calls, ['notes']);
  assert.equal(keys.size, 1);
  const stale = keys.get('Ctrl+Alt+N');
  await registry.sync(new Map());
  stale();
  assert.deepEqual(calls, ['notes']);
  assert.equal(keys.size, 0);
});
test('revocation interrupts registration and never persists a late success', async () => {
  let finish, invoke;
  const released = [];
  const keys = appKeys(
    {
      register(_, fn) {
        invoke = fn;
        return new Promise((resolve) => (finish = resolve));
      },
      unregister: (k) => released.push(k)
    },
    () => assert.fail('stale activation')
  );
  const result = keys.commit('id', 'Ctrl+Alt+Q', () => assert.fail('stale write'));
  keys.reset();
  finish(true);
  assert.equal(await result, 'failed');
  invoke();
  assert.deepEqual(released, ['Ctrl+Alt+Q']);
});
test('system conflict preserves old key and does not retry an active binding', async () => {
  const attempts = [];
  const keys = appKeys(
    {
      register(k) {
        attempts.push(k);
        return k !== 'Ctrl+Alt+M';
      },
      unregister: () => assert.fail('lost key')
    },
    () => {}
  );
  const desired = new Map([['id', 'Ctrl+Alt+N']]);
  await keys.sync(desired);
  await keys.sync(desired);
  assert.equal(await keys.commit('id', 'Ctrl+Alt+M', () => assert.fail('unexpected save')), 'busy');
  assert.deepEqual(keys.ids(), ['id']);
  assert.equal(attempts.length, 2);
});
test('restarting after failed persistence cannot resurrect staged preferences', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'app-keys-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'keys.json');
  const store = appKeyStore(file);
  const id = 'c009154b-a016-42ec-bcea-cdd9fcb23ace';
  const old = { [id]: { key: 'Ctrl+Alt+N', separate: true } };
  assert.ok(store.write('a', old));
  mkdirSync(file + '.tmp');
  assert.equal(store.write('a', {}), false);
  assert.deepEqual(store.read('a'), old);
  rmSync(file + '.tmp', { recursive: true });
  assert.ok(store.write('b', {}));
  assert.deepEqual(appKeyStore(file).read('a'), old);
  assert.deepEqual(appKeyStore(file).read('b'), {});
});
test('unrelated reconciliation does not cancel a pending first save', async () => {
  let finish;
  const keys = appKeys(
    {
      register: () => new Promise((resolve) => (finish = resolve)),
      unregister: () => assert.fail('interrupted')
    },
    () => {}
  );
  const save = keys.commit('app', 'Ctrl+Alt+N', () => true);
  await keys.sync(new Map(), 'app');
  finish(true);
  assert.equal(await save, 'ok');
  assert.deepEqual(keys.ids(), ['app']);
});
test('clearing a shortcut waits for the system to release the key', async () => {
  let release;
  const keys = appKeys(
    { register: () => true, unregister: () => new Promise((done) => (release = done)) },
    () => {}
  );
  await keys.commit('a', 'Ctrl+Alt+N', () => true);
  let finished = false;
  const clear = keys.commit('a', undefined, () => true).then(() => (finished = true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finished, false);
  release();
  await clear;
  assert.ok(finished);
});

test('missing shortcut helper settles all pending registrations and reports one loss', async (t) => {
  const { windowsKeys } = await import('../src/main/windows-keys.ts');
  const directory = mkdtempSync(join(tmpdir(), 'mar-missing-keys-'));
  const losses = [];
  const adapter = windowsKeys((reason) => losses.push(reason), directory);
  t.after(() => {
    adapter.dispose();
    rmSync(directory, { recursive: true, force: true });
  });
  const idle = () => assert.fail('unexpected input');
  const results = await Promise.all([
    adapter.register('Ctrl+Alt+Q', idle),
    adapter.register('Ctrl+Alt+Y', idle)
  ]);
  assert.deepEqual(results, [false, false]);
  assert.deepEqual(losses, ['process or pipe closed']);
});

test(
  'Windows releases a real registration before the next owner claims it',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { windowsKeys } = await import('../src/main/windows-keys.ts');
    const directory = mkdtempSync(join(tmpdir(), 'mar-keys-'));
    const adapters = [];
    t.after(async () => {
      // Windows holds the executable open until both children have exited.
      for (const adapter of adapters) adapter.dispose();
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    });
    buildKeys(directory);
    const helper = join(directory, 'app-keys.exe');
    const image = readFileSync(helper);
    // The PE subsystem must be Windows GUI, with only redirected pipes for I/O.
    assert.equal(image.readUInt16LE(image.readUInt32LE(0x3c) + 24 + 68), 2);
    const reply = execFileSync(helper, [String(process.pid)], {
      input: '',
      encoding: 'ascii',
      timeout: 10000
    });
    assert.equal(reply.trim(), 'ready');
    const create = () =>
      windowsKeys((reason) => assert.fail('adapter exited unexpectedly: ' + reason), directory);
    const first = create(),
      second = create();
    adapters.push(first, second);
    const key = 'Ctrl+Alt+Shift+Q';
    const idle = () => assert.fail('unexpected input');
    assert.ok(await first.register(key, idle));
    assert.equal(await second.register(key, idle), false);
    // A request cancelled before its busy receipt must not terminate the other registrations.
    const other = 'Ctrl+Alt+Shift+Y';
    assert.ok(await second.register(other, idle));
    const pending = second.register(key, idle);
    await second.unregister(key);
    assert.equal(await pending, false);
    assert.equal(await first.register(other, idle), false);
    await second.unregister(other);
    await first.unregister(key);
    assert.ok(await second.register(key, idle));
    await second.unregister(key);
  }
);
test('an unavailable registration adapter cannot strand pending state or lose an old key', async () => {
  let failed = false;
  const keys = appKeys(
    {
      register() {
        if (failed) throw Error('adapter unavailable');
        return true;
      },
      unregister() {}
    },
    () => {}
  );
  assert.equal(await keys.commit('id', 'Ctrl+Alt+Q', () => true), 'ok');
  failed = true;
  assert.equal(
    await keys.commit('id', 'Ctrl+Alt+N', () => assert.fail('unexpected write')),
    'failed'
  );
  assert.deepEqual(keys.ids(), ['id']);
  failed = false;
  assert.equal(await keys.commit('id', 'Ctrl+Alt+N', () => true), 'ok');
});
test('clearing during automatic restore cancels the registration and ignores its late reply', async () => {
  let finish,
    fire,
    saved = false;
  const released = [];
  const keys = appKeys(
    {
      register(key, fn) {
        fire = fn;
        return new Promise((resolve) => (finish = resolve));
      },
      unregister(key) {
        released.push(key);
      }
    },
    () => assert.fail('stale key')
  );
  const key = 'Ctrl+Alt+N';
  const restore = keys.sync(new Map([['a', key]]));
  const clear = await keys.commit('a', undefined, () => {
    saved = true;
    return true;
  });
  finish(true);
  await restore;
  assert.equal(clear, 'ok');
  assert.ok(saved);
  assert.deepEqual(released, [key]);
  assert.deepEqual(keys.ids(), []);
  fire();
});
