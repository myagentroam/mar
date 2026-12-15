import { createRequire } from 'node:module';

// Lazy for hosts that never parse cells. The standalone diagnostics bundle
// supplies the same factory with inline WASM instead of a filesystem location.
export default function loadCompiler() {
  return createRequire(import.meta.url)(
    '../../../vendor/quickjs/runtime/emscripten-module.mjs'
  ).default();
}
