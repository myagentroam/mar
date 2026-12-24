import { build, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import { resolve } from 'node:path';

const filename = 'mini-app-ui.js';
/** One browser-native module. The iframe and workbench never share Vue objects.
 * Collect transitive inputs so the distribution's license inventory includes the compiler. */
async function bundle() {
  const root = resolve(import.meta.dirname, '..');
  const output = await build({
    configFile: false,
    root,
    publicDir: false,
    mode: 'production',
    logLevel: 'error',
    plugins: [vue()],
    resolve: { alias: [{ find: /^vue$/, replacement: 'vue/dist/vue.esm-bundler.js' }] },
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      write: false,
      // This is a final browser module, not an intermediate library. Minify it
      // as an application entry but preserve every export used by import maps.
      cssCodeSplit: false,
      rollupOptions: {
        input: resolve(root, 'src/mini-apps/mini-app-ui.ts'),
        preserveEntrySignatures: 'strict',
        output: { format: 'es', inlineDynamicImports: true }
      }
    }
  });
  const result = Array.isArray(output) ? output[0] : output;
  if (!result || !('output' in result)) throw Error('MINI_APP_UI_BUILD_FAILED');
  const script = result.output.find((chunk) => chunk.type === 'chunk');
  const css = result.output.find(
    (chunk) => chunk.type === 'asset' && chunk.fileName.endsWith('.css')
  );
  if (!script || !css || css.type !== 'asset') throw Error('MINI_APP_UI_OUTPUT_MISSING');
  const style = `{const sheet=document.createElement('style');sheet.textContent=${JSON.stringify(css.source.toString())};document.head.append(sheet);}`;
  return { source: style + '\n' + script.code, ids: script.moduleIds };
}
export function miniAppUiBundlePlugin(): Plugin {
  let built: ReturnType<typeof bundle> | undefined;
  return {
    name: 'mar-mini-app-ui',
    configureServer(server) {
      server.middlewares.use('/' + filename, async (_req, res, next) => {
        try {
          built ??= bundle();
          const { source } = await built;
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
          res.end(source);
        } catch (error) {
          built = undefined;
          next(error);
        }
      });
    },
    handleHotUpdate(context) {
      if (/[/\\](?:mar-ui|mini-apps)[/\\]/u.test(context.file)) built = undefined;
    },
    async generateBundle(_options, outputs) {
      const result = await bundle();
      const main = Object.values(outputs).find((o) => o.type === 'chunk' && o.isEntry);
      if (!main || main.type !== 'chunk' || !main.facadeModuleId)
        throw Error('MINI_APP_UI_ENTRY_MISSING');
      const info = this.getModuleInfo(main.facadeModuleId);
      if (!info) throw Error('MINI_APP_UI_ENTRY_MISSING');
      info.meta.marEmbeddedDistributionModules = result.ids;
      this.emitFile({ type: 'asset', fileName: filename, source: result.source });
    }
  };
}
