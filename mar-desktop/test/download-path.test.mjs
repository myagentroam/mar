import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stageDownload } from '../src/main/download-path.ts';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-download-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('downloads never overwrite files created while transfers are running', async (t) => {
  const dir = await fixture(t);
  const first = stageDownload(dir, 'a.b.txt');
  const second = stageDownload(dir, 'a.b.txt');
  await writeFile(first.path, 'first');
  await writeFile(second.path, 'second');
  await writeFile(join(dir, 'a.b.txt'), 'other');
  assert.equal(second.complete(), join(dir, 'a.b (1).txt'));
  assert.equal(first.complete(), join(dir, 'a.b (2).txt'));
  assert.equal(await readFile(join(dir, 'a.b.txt'), 'utf8'), 'other');
  assert.equal(await readFile(join(dir, 'a.b (1).txt'), 'utf8'), 'second');
  assert.equal(await readFile(join(dir, 'a.b (2).txt'), 'utf8'), 'first');
  assert.equal((await readdir(dir)).length, 3);
});

test('cancelled or missing transfers leave no placeholder or successful result', async (t) => {
  const dir = await fixture(t);
  const target = stageDownload(dir, '.probe');
  await writeFile(target.path, 'partial');
  target.release();
  assert.equal(stageDownload(dir, 'file').complete(), undefined);
  assert.deepEqual(await readdir(dir), []);
});

test('unavailable directories and non-leaf names leave Save As in control', async (t) => {
  const dir = await fixture(t);
  assert.equal(stageDownload(join(dir, 'missing'), 'file'), undefined);
  for (const name of ['.', '..', '../outside', 'a\\b', 'name:stream'])
    assert.equal(stageDownload(dir, name), undefined);
  assert.deepEqual(await readdir(dir), []);
});
