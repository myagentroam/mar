import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyNativeScriptPatch } from '../../scripts/computer-use-runtime/build-native.mjs';

test('applies the Cua patch inside a staging directory nested under the product checkout', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mar-cua-patch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  const checkout = join(root, 'staging', 'source');
  const patch = join(root, 'native.patch');
  const source = join(checkout, 'prelude.js');
  await mkdir(checkout, { recursive: true });
  await writeFile(source, 'const native = true;\n');
  await writeFile(
    patch,
    'diff --git a/prelude.js b/prelude.js\n--- a/prelude.js\n+++ b/prelude.js\n@@ -1 +1 @@\n-const native = true;\n+const extended = true;\n'
  );
  await applyNativeScriptPatch(checkout, patch);
  assert.equal(await readFile(source, 'utf8'), 'const extended = true;\n');
});
