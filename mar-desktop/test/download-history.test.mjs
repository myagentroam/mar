import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { downloadHistory } from '../src/main/download-history.ts';

const week = 7 * 24 * 60 * 60 * 1000;
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mar-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'downloads.json');
  const open = (changed = () => {}) => {
    const store = downloadHistory(file, changed);
    t.after(() => store.dispose());
    return store;
  };
  return { dir, file, open };
}
function add(store, key, name, path) {
  const entry = {
    id: store.nextId(),
    name,
    state: path ? 'completed' : 'interrupted',
    received: 2,
    total: 3
  };
  store.finish(key, entry, path);
  return entry.id;
}

test('restart keeps the latest 100 finished downloads per server; removal and clear never delete files', (t) => {
  const { dir, open } = fixture(t);
  const path = join(dir, 'result.txt');
  writeFileSync(path, 'ok');
  const first = open();
  add(first, 'other', 'private');
  for (let i = 0; i < 101; i++) add(first, 'server', String(i));
  add(first, 'server', 'result.txt', path);
  first.dispose();
  const second = open();
  const list = second.list('server');
  assert.equal(list.length, 100);
  assert.equal(list[0].entry.name, '2');
  assert.equal(list.at(-1).path, path);
  assert.equal(second.remove('other', list[0].entry.id), false);
  assert.equal(second.remove('server', list[0].entry.id), true);
  second.dispose();
  const third = open();
  assert.equal(third.list('server').length, 99);
  third.remove('server');
  third.dispose();
  const last = open();
  assert.equal(last.list('server').length, 0);
  assert.equal(last.list('other')[0].entry.name, 'private');
  assert.equal(readFileSync(path, 'utf8'), 'ok');
});

test('seven days from completion expires idle servers on the timer and on cold start', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const { file, open } = fixture(t);
  let changes = 0;
  const store = open(() => changes++);
  add(store, 'a', 'older');
  t.mock.timers.tick(10);
  add(store, 'b', 'newer');
  t.mock.timers.tick(week - 11);
  assert.equal(store.list('a').length, 1);
  const before = changes;
  t.mock.timers.tick(1);
  assert.equal(changes, before + 1);
  assert.equal(store.list('a').length, 0);
  assert.equal(store.list('b').length, 1);
  store.dispose();
  t.mock.timers.tick(10);
  assert.equal(open().list('b').length, 0);
  assert.ok(!readFileSync(file, 'utf8').includes('newer'));
});

test('invalid history does not block new downloads', (t) => {
  const { file, open } = fixture(t);
  writeFileSync(file, '{');
  const store = open();
  assert.deepEqual(store.list('a'), []);
  add(store, 'a', 'valid');
  store.dispose();
  assert.equal(open().list('a')[0].entry.name, 'valid');
});

test('resume expires records even when the timer did not advance during sleep', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const { file, open } = fixture(t);
  const store = open();
  add(store, 'old', 'expired');
  t.mock.timers.setTime(1000 + week);
  store.resume();
  assert.deepEqual(store.list('old'), []);
  assert.ok(!readFileSync(file, 'utf8').includes('expired'));
});
