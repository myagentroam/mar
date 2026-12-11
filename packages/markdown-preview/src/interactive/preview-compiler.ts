import { transform } from '@babel/standalone';
import type { TsxCompiler } from 'partial-react/compiler';
import { completePartialTsx } from 'partial-tsx';

/** Adapt partial-react to the sandbox's bundled compiler and fixed module allowlist. */
export const previewCompiler: TsxCompiler = {
  async compile(input, { partial, previousCode } = {}) {
    if (input.length > 48_000) throw new Error('Preview source exceeds its size limit');
    // Only complete an open prefix. Closed source is compiled exactly as written.
    const source = partial ? completePartialTsx(input, { mode: 'streaming' }) : input;
    const compiled = transform(source, {
      filename: 'preview.tsx',
      babelrc: false,
      configFile: false,
      presets: ['typescript', ['react', { runtime: 'automatic' }]],
      plugins: [['transform-modules-commonjs', { allowTopLevelThis: false }]],
      sourceType: 'module',
      comments: false
    }).code!;
    const code = `const exports = {};
((require, exports) => {
${compiled}
})(globalThis.__marPreviewModule, exports);
export default exports.default;`;
    return { code, source, changed: code !== previousCode };
  }
};
