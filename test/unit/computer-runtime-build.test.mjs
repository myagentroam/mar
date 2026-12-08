import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  applyNativeScriptPatch,
  buildWindowsIndicator,
  computerUseIndicatorFilename
} from '../../scripts/computer-use-runtime/build-native.mjs';
import {
  computerUseRuntimeTreeSha256,
  expectedComputerUseRuntimeSource,
  readComputerUseRuntimeLock,
  verifyPreparedComputerUseRuntime
} from '../../scripts/prepare-computer-use-runtime.mjs';

test('requires a Windows indicator in the prepared runtime tree', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mar-cua-runtime-layout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = await readComputerUseRuntimeLock();
  const target = 'win32-x64';
  const writeIdentity = async () =>
    writeFile(
      join(root, '.mar-runtime-source.json'),
      JSON.stringify(
        await expectedComputerUseRuntimeSource(
          lock,
          target,
          await computerUseRuntimeTreeSha256(root)
        )
      )
    );
  await writeIdentity();
  await assert.rejects(
    verifyPreparedComputerUseRuntime(root, lock, target),
    /COMPUTER_RUNTIME_INDICATOR_INVALID/
  );
  await writeFile(join(root, 'mar-computer-use-indicator.exe'), 'fixture');
  await writeIdentity();
  assert.equal((await verifyPreparedComputerUseRuntime(root, lock, target)).target, target);
});

test(
  'builds and loads the Windows indicator without opening a desktop window',
  {
    skip: process.platform !== 'win32'
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'mar-cua-indicator-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const executable = join(root, computerUseIndicatorFilename(process.platform));
    const source = join(
      import.meta.dirname,
      '../../scripts/computer-use-runtime/indicator-windows.cs'
    );
    await buildWindowsIndicator(source, executable);
    assert.equal(
      execFileSync(executable, ['--version'], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true
      }).trim(),
      'mar-computer-use-indicator'
    );
  }
);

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
