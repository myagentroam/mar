import { createRequire } from 'node:module';
import { dirname, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function quickjsWorkerAssets() {
  // Resolve before spawning: sandbox mounts include resolved dependency roots, not the Host's symlinks.
  const core = import.meta.resolve('quickjs-emscripten-core');
  // Both src and dist resolve the same pinned runtime. Mount only its files, not the build recipe.
  const variant = new URL('../../../vendor/quickjs/runtime/index.mjs', import.meta.url).href;
  const ffi = pathToFileURL(createRequire(core).resolve('@jitl/quickjs-ffi-types')).href;
  const dependencyRoot = (url: string) => {
    const root = dirname(dirname(fileURLToPath(url)));
    // pnpm's sibling dependencies are symlinks; keep the package-local node_modules tree visible.
    return root.includes(`${sep}.pnpm${sep}`) ? dirname(dirname(root)) : root;
  };
  return {
    entry: fileURLToPath(new URL('./worker.js', import.meta.url)),
    core,
    variant,
    runtimeDirectories: [
      ...new Set([
        fileURLToPath(new URL('.', import.meta.url)),
        fileURLToPath(new URL('../input-diagnostics/', import.meta.url)),
        fileURLToPath(new URL('../../shared/streams/', import.meta.url)),
        dependencyRoot(core),
        dirname(fileURLToPath(variant)),
        dependencyRoot(ffi)
      ])
    ]
  };
}
