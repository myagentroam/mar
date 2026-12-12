import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { startViteFixture } from './vite-fixture.js';

const productRoot = resolve(import.meta.dirname, '../../..');
const fixtureRoot = resolve(productRoot, 'test/e2e/support');
const webCoreRequire = createRequire(resolve(productRoot, 'packages/web-core/package.json'));

export async function startPromptCompletionViteFixture(): Promise<{
  readonly url: string;
  close(): Promise<void>;
}> {
  const [{ createServer }, vuePlugin] = await Promise.all([
    import(webCoreRequire.resolve('vite')),
    import(webCoreRequire.resolve('@vitejs/plugin-vue'))
  ]);
  return startViteFixture((cacheDir) =>
    createServer({
      root: fixtureRoot,
      cacheDir,
      configFile: false,
      plugins: [vuePlugin.default()],
      optimizeDeps: { entries: ['index.html', 'composer-reference-browser.html'] },
      resolve: {
        alias: {
          vue: webCoreRequire.resolve('vue/dist/vue.esm-bundler.js')
        }
      },
      server: {
        host: '127.0.0.1',
        port: 0,
        fs: { allow: [productRoot] }
      },
      appType: 'spa',
      logLevel: 'error'
    })
  );
}
