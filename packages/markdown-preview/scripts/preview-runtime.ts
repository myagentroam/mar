import { resolve } from 'node:path';
import { build } from 'esbuild';
import type { Plugin } from 'vite';

const icons = 'virtual:mar-preview-icons';
const id = 'virtual:mar-interactive-preview-runtime';

/** Prebundle the lazy preview and icon modules and preserve their inputs for distribution notices. */
export function markdownPreviewRuntimePlugin(): Plugin {
  return {
    name: 'mar-markdown-interactive-preview-runtime',
    resolveId(source) {
      if (source === id || source === icons) return `\0${source}`;
    },
    async load(source) {
      const iconChunk = source === `\0${icons}`;
      if (!iconChunk && source !== `\0${id}`) return;
      const workingDirectory = resolve(import.meta.dirname, '..');
      const bundled = await build({
        // The lazy icon bundle must use the preview's React dispatcher, not
        // the host application's copy. Keep the dependency in distribution metadata.
        ...(iconChunk
          ? {
              format: 'cjs' as const,
              entryPoints: ['lucide-react'],
              external: ['react'],
              banner: {
                js: 'export function loadIcons(require) { const module = {exports:{}}; const exports = module.exports;'
              },
              footer: { js: 'return module.exports; }' }
            }
          : {
              format: 'esm' as const,
              entryPoints: ['src/interactive/preview-runtime.ts'],
              external: [icons]
            }),
        loader: { '.css': 'text' },
        absWorkingDir: workingDirectory,
        bundle: true,
        minify: true,
        write: false,
        metafile: true,
        legalComments: 'inline',
        jsx: 'automatic',
        define: { 'process.env.NODE_ENV': '"production"' }
      });
      const modules = Object.keys(bundled.metafile.inputs)
        .map((path) => resolve(workingDirectory, path))
        .filter((path) => !path.includes('/(disabled):'));
      for (const path of modules) if (!path.includes('/node_modules/')) this.addWatchFile(path);
      return {
        code: bundled.outputFiles[0]!.text,
        meta: { marEmbeddedDistributionModules: modules, marPreviewIcons: iconChunk }
      };
    }
  };
}
