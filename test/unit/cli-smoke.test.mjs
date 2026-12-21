import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = new URL('../../', import.meta.url);

function runCli(entrypoint, args) {
  return execFileSync(process.execPath, [fileURLToPath(new URL(entrypoint, root)), ...args], {
    cwd: fileURLToPath(root),
    encoding: 'utf8',
    timeout: 10_000
  });
}

test('compiled Node CLI reports health on the current platform without configuration', () => {
  const { bin } = JSON.parse(readFileSync(new URL('mar-node/package.json', root), 'utf8'));
  const entry = `mar-node/${bin['mar-node']}`;
  assert.match(readFileSync(new URL(entry, root), 'utf8'), /^#!\/usr\/bin\/env node\n/u);
  assert.deepEqual(JSON.parse(runCli(entry, ['status'])), {
    status: 'ok',
    platform: process.platform
  });
});

test('compiled Agent CLI exposes help without model credentials', () => {
  assert.match(runCli('mar-agent/dist/cli/main.js', ['--help']), /^maragent - MAR coding agent/u);
});

test('compiled Node commands report the Node version without a Server', () => {
  const { bin, version } = JSON.parse(readFileSync(new URL('mar-node/package.json', root), 'utf8'));
  for (const command of ['marctl', 'marnodes', 'marssh', 'marscp']) {
    assert.equal(runCli(`mar-node/${bin[command]}`, ['--version']).trim(), `marctl ${version}`);
  }
});
