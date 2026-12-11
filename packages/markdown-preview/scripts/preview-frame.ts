import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import type { Plugin } from 'vite';

const id = 'virtual:mar-interactive-preview-frame';
const doc = (csp: string, body: string, css = '') =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer">${css && `<style>${css}</style>`}</head><body>${body}</body></html>`;
const escapeScript = (script: string) => script.replace(/<\/script/giu, '<\\/script');
const hash = (script: string) => `'sha256-${createHash('sha256').update(script).digest('base64')}'`;
const blocked = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'";

/** Bundle pinned preview dependencies into a lazily loaded, network-constrained frame. */
export function markdownPreviewFramePlugin(): Plugin {
  return {
    name: 'mar-markdown-interactive-preview-frame',
    resolveId(source) {
      if (source === id) return `\0${id}`;
    },
    async load(source) {
      if (source !== `\0${id}`) return;
      const workingDirectory = resolve(import.meta.dirname, '..');
      const cssPath = resolve(workingDirectory, 'src/interactive/preview-frame.css');
      const [css, bundled] = await Promise.all([
        readFile(cssPath, 'utf8'),
        build({
          absWorkingDir: workingDirectory,
          entryPoints: ['src/interactive/preview-frame-runtime.ts'],
          bundle: true,
          minify: true,
          write: false,
          metafile: true,
          legalComments: 'inline',
          jsx: 'automatic',
          // Fast Refresh uses the development renderer. This bundle never runs in the host.
          alias: { crypto: resolve(workingDirectory, 'src/interactive/refresh-crypto.ts') },
          define: { 'process.env.NODE_ENV': '"development"' }
        })
      ]);
      const modules = Object.keys(bundled.metafile.inputs)
        .map((path) => resolve(workingDirectory, path))
        .filter((path) => !path.includes('/(disabled):'));
      for (const path of [...modules, cssPath])
        if (!path.includes('/node_modules/')) this.addWatchFile(path);
      const script = escapeScript(bundled.outputFiles[0]!.text);
      const runtime = doc(
        `${blocked}; script-src ${hash(script)} 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:`,
        `<div id="preview"></div><script>${script}</script>`,
        css
      );
      // The trusted outer document only sizes the inner viewport and passes through the private port.
      // Its frame-src also applies when the inner document attempts to navigate itself.
      const bootstrap = escapeScript(
        `const child=document.querySelector('iframe');const send=function(e){if(e.source!==parent||e.ports.length!==1)return;removeEventListener('message',send);const port=e.ports[0];const forward=()=>child.contentWindow.postMessage(null,'*',[port]);if(child.dataset.loaded)forward();else child.addEventListener('load',forward,{once:true});};addEventListener('message',send);child.addEventListener('load',()=>child.dataset.loaded='1',{once:true});child.srcdoc=${JSON.stringify(runtime)};`
      );
      const html = doc(
        `${blocked}; script-src ${hash(bootstrap)} ${hash(script)} 'unsafe-eval'; style-src 'unsafe-inline'`,
        `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="" style="display:block;width:100%;height:100%;border:0"></iframe><script>${bootstrap}</script>`,
        'html,body{height:100%;margin:0;overflow:hidden}'
      );
      return {
        code: `export default ${JSON.stringify(html)};`,
        meta: { marEmbeddedDistributionModules: modules }
      };
    }
  };
}
