import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { startViteFixture } from './vite-fixture.js';

const productRoot = resolve(import.meta.dirname, '../../..');
const webRequire = createRequire(resolve(productRoot, 'packages/web-core/package.json'));

export async function startUserManagementFixture() {
  const [{ createServer }, vue] = await Promise.all([
    import(webRequire.resolve('vite')),
    import(webRequire.resolve('@vitejs/plugin-vue'))
  ]);
  return startViteFixture(
    (cacheDir) =>
      createServer({
        root: productRoot,
        cacheDir,
        configFile: false,
        plugins: [vue.default()],
        optimizeDeps: { entries: ['test/e2e/support/user-management.html'] },
        resolve: {
          alias: {
            '@': resolve(productRoot, 'ee/web/src'),
            vue: webRequire.resolve('vue/dist/vue.esm-bundler.js')
          }
        },
        server: {
          host: '127.0.0.1',
          port: 0,
          fs: { allow: [productRoot] },
          watch: { ignored: [resolve(productRoot, 'test/runs/**')] }
        },
        logLevel: 'error'
      }),
    'test/e2e/support/user-management.html'
  );
}
