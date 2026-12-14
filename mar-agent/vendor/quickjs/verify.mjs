// Build-time integrity gate. The worker never downloads, compiles or hashes the runtime.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import lock from './quickjs.lock.json' with { type: 'json' };
import agent from '../../package.json' with { type: 'json' };

if (agent.dependencies['quickjs-emscripten-core'] !== lock.core)
  throw new Error('QuickJS core and bundled FFI must be upgraded together.');
const runtime = process.argv[2] ?? resolve(import.meta.dirname, 'runtime');
for (const [name, expected] of Object.entries(lock.runtime)) {
  const bytes = await readFile(resolve(runtime, name));
  if (createHash('sha256').update(bytes).digest('hex') !== expected)
    throw new Error(`QuickJS ${lock.version}: SHA-256 mismatch for ${name}`);
}
console.log(`Verified QuickJS ${lock.version}`);
