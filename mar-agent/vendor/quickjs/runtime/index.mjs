const variant = {
  type: 'sync',
  importFFI: () => import('./ffi.mjs').then((module) => module.QuickJSFFI),
  importModuleLoader: () => import('./emscripten-module.mjs').then((module) => module.default)
};
export default variant;
