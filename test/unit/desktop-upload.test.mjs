import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { uploadDesktop } from '../../scripts/desktop-upload.mjs';

const hash = (data) => createHash('sha256').update(data).digest('hex');
test('upload only the approved original to its tagged draft', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-upload-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = 'a'.repeat(40),
    version = '0.20.5',
    tag = 'desktop-v' + version;
  const receipt = {
    target: 'win32-x64',
    version,
    source,
    signed: false,
    run: '123',
    attempt: '1',
    file: 'MAR-Desktop-0.20.5-win-x64.exe',
    sha256: hash('original')
  };
  const manifest = JSON.stringify({
    version,
    source,
    workflow: 'desktop-build.yml',
    receipts: [{ ...receipt, artifact: 55 }]
  });
  const draft = {
    id: 42,
    tag_name: tag,
    draft: true,
    assets: [{ name: 'desktop.json', id: 9, digest: 'sha256:' + hash(manifest) }]
  };
  const run = {
    head_sha: source,
    head_branch: 'main',
    event: 'workflow_dispatch',
    path: '.github/workflows/desktop-build.yml',
    conclusion: 'success',
    run_attempt: 1
  };
  let artifactId = 55,
    uploads = 0,
    bytes = 'original',
    ref = source;
  const gh = async (args) => {
    const [, path] = args;
    if (path.endsWith('/releases/42')) return JSON.stringify(draft);
    if (path.endsWith('/releases/assets/9')) return manifest;
    if (path.endsWith('/commits/refs/tags/' + tag)) return ref;
    if (path.endsWith('/actions/runs/123')) return JSON.stringify(run);
    if (path.endsWith('/actions/runs/123/artifacts'))
      return JSON.stringify({
        artifacts: [{ id: artifactId, name: 'desktop-win32-x64-1', expired: false }]
      });
    if (path === 'download') {
      assert.equal(args[2], '123');
      await writeFile(join(args.at(-1), receipt.file), bytes);
      await writeFile(join(args.at(-1), 'receipt.json'), JSON.stringify(receipt));
      return '';
    }
    if (path === 'upload') {
      assert.equal(args[2], tag);
      assert.ok(!args.includes('--clobber'));
      uploads++;
      return '';
    }
    throw Error('Unexpected ' + path);
  };
  const upload = (digest = hash(manifest)) =>
    uploadDesktop({ source, release: '42', digest, dir }, gh);
  await assert.rejects(upload('b'.repeat(64)), /MANIFEST/);
  draft.draft = false;
  await assert.rejects(upload(), /DRAFT/);
  draft.draft = true;
  ref = 'b'.repeat(40);
  await assert.rejects(upload(), /TAG/);
  ref = source;
  run.conclusion = 'failure';
  await assert.rejects(upload(), /BUILD/);
  run.conclusion = 'success';
  artifactId = 56;
  await assert.rejects(upload(), /ARTIFACT/);
  artifactId = 55;
  receipt.signed = true;
  await assert.rejects(upload(), /RECEIPT/);
  receipt.signed = false;
  bytes = 'tampered';
  await assert.rejects(upload(), /CHANGED/);
  bytes = 'original';
  assert.equal(uploads, 0);
  await upload();
  assert.equal(uploads, 1);
  draft.assets.push({ name: receipt.file, digest: 'sha256:' + receipt.sha256 });
  await upload();
  assert.equal(uploads, 1);
  draft.assets[1].digest = 'sha256:' + hash('other');
  await assert.rejects(upload(), /CONFLICT/);
  assert.equal(uploads, 1);
});
