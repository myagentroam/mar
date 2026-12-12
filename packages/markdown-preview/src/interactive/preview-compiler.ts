import { disableScriptTags, transform } from '@babel/standalone';
import type { TsxCompiler } from 'partial-react/compiler';
import { completePartialTsx } from 'partial-tsx';

// Only compile the requested TSX, never scan the surrounding page for Babel scripts.
disableScriptTags();
let sequence = 0;

/** Scope partial-react's page-wide compiled module cache to one fence, even for identical TSX. */
export function createPreviewCompiler(): TsxCompiler {
  const instance = ++sequence;
  let lastTransform: { source: string; code: string } | undefined;
  return {
    async compile(input, { partial, previousCode } = {}) {
      if (input.length > 48_000) throw new Error('Preview source exceeds its size limit');
      // Only complete an open prefix. Closed source is compiled exactly as written.
      const source = partial ? completePartialTsx(input, { mode: 'streaming' }) : input;
      if (lastTransform?.source === source) {
        return { ...lastTransform, changed: lastTransform.code !== previousCode };
      }
      const compiled = transform(source, {
        filename: 'preview.tsx',
        babelrc: false,
        configFile: false,
        presets: ['typescript', ['react', { runtime: 'automatic' }]],
        plugins: [
          'transform-dynamic-import',
          ['transform-modules-commonjs', { allowTopLevelThis: false }]
        ],
        sourceType: 'module',
        comments: false
      }).code!;
      // Keep playground-style React and render() outside the authored module so its own
      // bindings win. Capture the element, never create a second root or page globals.
      // Like partial-react's default entry, run an unkeyed function in its stable slot:
      // an element with a new module-local component type would remount on every edit.
      const code = `// Preview ${instance}
const require = globalThis[Symbol.for("mar.preview.module")];
const React = require("react");
let entry;
const render = element => { entry = element; };
const exports = {};
((require, exports) => {
${compiled}
})(require, exports);
function renderEntry(element) {
  if (!React.isValidElement(element)) return undefined;
  const { type: Component, props, key } = element;
  if (key === null && typeof Component === 'function' && !Component.prototype?.isReactComponent)
    return () => Component(props);
  return () => element;
}
export default exports.default ?? renderEntry(entry);`;
      lastTransform = { source, code };
      return { code, source, changed: code !== previousCode };
    }
  };
}
