import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import type { Plugin } from 'vite';

const id = 'virtual:mar-vega-chart-frame';

/** Produces the only executable content permitted by the opaque chart frame's CSP. */
export function markdownChartFramePlugin(): Plugin {
  return {
    name: 'mar-markdown-chart-frame',
    resolveId(source) {
      if (source === id) return `\0${id}`;
    },
    async load(source) {
      if (source !== `\0${id}`) return;
      const workingDirectory = resolve(import.meta.dirname, '..');
      const bundled = await build({
        absWorkingDir: workingDirectory,
        entryPoints: ['src/chart/chart-frame-runtime.ts'],
        bundle: true,
        minify: true,
        write: false,
        metafile: true,
        legalComments: 'inline',
        define: { 'process.env.NODE_ENV': '"production"' }
      });
      const modules = Object.keys(bundled.metafile.inputs).map((path) =>
        resolve(workingDirectory, path)
      );
      for (const path of modules) if (!path.includes('/node_modules/')) this.addWatchFile(path);
      const script = bundled.outputFiles[0]!.text.replace(/<\/script/giu, '<\\/script');
      const hash = createHash('sha256').update(script).digest('base64');
      const csp = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; connect-src http: https: data: blob:; img-src http: https: data: blob:; base-uri 'none'; form-action 'none'`;
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"></head><body><script>${script}</script></body></html>`;
      return {
        code: `export default ${JSON.stringify(html)};`,
        meta: { marEmbeddedDistributionModules: modules }
      };
    }
  };
}
