import { resolve } from 'node:path';
import { build } from 'esbuild';
import type { Plugin } from 'vite';

const id = 'virtual:mar-interactive-preview-runtime';

/** Prebundle one lazy browser module and preserve its inputs for distribution notices. */
export function markdownPreviewRuntimePlugin(): Plugin {
  return {
    name: 'mar-markdown-interactive-preview-runtime',
    resolveId(source) {
      if (source === id) return `\0${id}`;
    },
    async load(source) {
      if (source !== `\0${id}`) return;
      const workingDirectory = resolve(import.meta.dirname, '..');
      const bundled = await build({
        format: 'esm',
        loader: { '.css': 'text' },
        absWorkingDir: workingDirectory,
        entryPoints: ['src/interactive/preview-runtime.ts'],
        bundle: true,
        minify: true,
        write: false,
        metafile: true,
        legalComments: 'inline',
        jsx: 'automatic',
        // Only the injected compiler is used; partial-react's Node-only paths cannot
        // run in this browser bundle.
        external: ['node:*'],
        define: { 'process.env.NODE_ENV': '"production"' }
      });
      const modules = Object.keys(bundled.metafile.inputs)
        .map((path) => resolve(workingDirectory, path))
        .filter((path) => !path.includes('/(disabled):'));
      for (const path of modules) if (!path.includes('/node_modules/')) this.addWatchFile(path);
      return {
        code: bundled.outputFiles[0]!.text,
        meta: { marEmbeddedDistributionModules: modules }
      };
    }
  };
}
