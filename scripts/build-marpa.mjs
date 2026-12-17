import { build } from 'esbuild';
import { resolve } from 'node:path';
// Only the foreground CLI and its local copy worker enter the offline sandbox.
await build({
  absWorkingDir: resolve(import.meta.dirname, '..'),
  entryPoints: ['mar-node/marpa/remote.mjs'],
  platform: 'node',
  format: 'esm',
  target: 'node22',
  bundle: true,
  outfile: 'mar-node/dist/marpa-remote.mjs'
});
