import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const repo = 'myagentroam/mar';
function check(ok, reason) {
  if (!ok) throw Error('DESKTOP_UPLOAD_' + reason);
}

// The privileged job only reads data from the build: never run code from its artifact.
export async function uploadDesktop({ source, release, digest, dir }, gh) {
  check(
    /^[a-f0-9]{40}$/.test(source) && /^[1-9]\d*$/.test(release) && /^[a-f0-9]{64}$/.test(digest),
    'INPUT'
  );
  const api = async (path, ...args) => gh(['api', `repos/${repo}/${path}`, ...args]);
  const json = async (path) => JSON.parse(await api(path));
  const draft = await json('releases/' + release);
  check(draft.draft && String(draft.id) === release, 'DRAFT');
  const asset = draft.assets.find((a) => a.name === 'desktop.json');
  check(asset?.digest === 'sha256:' + digest, 'MANIFEST');
  const raw = await api('releases/assets/' + asset.id, '-H', 'Accept: application/octet-stream');
  check(createHash('sha256').update(raw).digest('hex') === digest, 'MANIFEST');
  const manifest = JSON.parse(raw);
  const { version, receipts } = manifest;
  const tag = 'desktop-v' + version;
  check(
    /^\d+\.\d+\.\d+$/.test(version) &&
      draft.tag_name === tag &&
      manifest.source === source &&
      manifest.workflow === 'desktop-build.yml' &&
      receipts.length > 0,
    'MANIFEST'
  );
  check((await api('commits/refs/tags/' + tag, '--jq', '.sha')).trim() === source, 'TAG');
  for (const { artifact, ...receipt } of receipts) {
    const { target, run, attempt, file, sha256 } = receipt;
    check(
      receipt.source === source &&
        receipt.version === version &&
        receipt.signed === false &&
        /^[1-9]\d*$/.test(run) &&
        /^[1-9]\d*$/.test(attempt) &&
        /^[a-z0-9-]+$/.test(target) &&
        /^MAR-Desktop-[\w.-]+$/.test(file) &&
        /^[a-f0-9]{64}$/.test(sha256),
      'RECEIPT'
    );
    const path = 'actions/runs/' + run;
    const build = await json(path);
    check(
      build.head_sha === source &&
        build.head_branch === 'main' &&
        build.event === 'workflow_dispatch' &&
        build.path === '.github/workflows/desktop-build.yml' &&
        build.conclusion === 'success' &&
        String(build.run_attempt) === attempt,
      'BUILD'
    );
    const name = `desktop-${target}-${attempt}`;
    const matches = (await json(path + '/artifacts')).artifacts.filter((a) => a.name === name);
    check(matches.length === 1 && matches[0].id === artifact && !matches[0].expired, 'ARTIFACT');
    const existing = draft.assets.find((a) => a.name === file);
    if (existing) {
      check(existing.digest === 'sha256:' + sha256, 'CONFLICT');
      continue;
    }
    const folder = await mkdtemp(join(dir, 'installer-'));
    await gh(['run', 'download', run, '-R', repo, '-n', name, '-D', folder]);
    const installer = join(folder, file);
    const record = join(folder, 'receipt.json');
    check(
      (await lstat(record)).isFile() &&
        (await lstat(installer)).isFile() &&
        isDeepStrictEqual(JSON.parse(await readFile(record, 'utf8')), receipt),
      'RECEIPT'
    );
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(installer)) hash.update(chunk);
    check(hash.digest('hex') === sha256, 'CHANGED');
    const current = await json('releases/' + release);
    check(
      current.draft &&
        current.tag_name === tag &&
        current.assets.some((a) => a.id === asset.id && a.digest === asset.digest),
      'DRAFT'
    );
    await gh(['release', 'upload', tag, installer, '-R', repo]);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-upload-'));
  try {
    await uploadDesktop(
      {
        dir,
        source: process.env.GITHUB_SHA,
        release: process.env.RELEASE_ID,
        digest: process.env.MANIFEST_SHA256
      },
      (args) => execFileSync('gh', args, { encoding: 'utf8' })
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
