import { createHash } from 'node:crypto';
import { basename } from 'node:path';

export const agentQuickJSFiles = new Set([
  'vendor/quickjs/runtime/NOTICE',
  'vendor/quickjs/runtime/index.mjs',
  'vendor/quickjs/runtime/ffi.mjs',
  'vendor/quickjs/runtime/emscripten-module.mjs',
  'vendor/quickjs/runtime/emscripten-module.wasm'
]);

// The lock supplies the digests, not the list of files that must be checked.
export async function verifyQuickJS(lock, agent, readAsset) {
  if (!lock.core || agent.dependencies?.['quickjs-emscripten-core'] !== lock.core)
    throw new Error('QuickJS core and bundled FFI must be upgraded together.');
  if (Object.keys(lock.runtime ?? {}).length !== agentQuickJSFiles.size)
    throw new Error('Invalid QuickJS runtime pins.');
  for (const path of agentQuickJSFiles) {
    const name = basename(path);
    const expected = lock.runtime[name];
    if (!expected) throw new Error(`Invalid QuickJS runtime pins: missing ${name}`);
    const bytes = await readAsset(path);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== expected)
      throw new Error(`QuickJS ${lock.version}: SHA-256 mismatch for ${name}`);
  }
}
