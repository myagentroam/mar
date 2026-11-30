import { join } from 'node:path';
import { preview } from 'vite';
import { build } from 'vitepress';

const snapshot = process.argv[2];
if (!snapshot || !process.send) throw new Error('Start development help through pnpm dev.');

const outDir = join(snapshot, 'dist');

await build('docs', {
  outDir: join(outDir, 'docs'),
  onAfterConfigResolve(config) {
    // OutDir alone does not isolate VitePress's temporary SSR bundle.
    config.tempDir = join(snapshot, 'ssr');
    config.cacheDir = join(snapshot, 'cache');
  }
});

// Bind before reporting the port so concurrent launchers cannot claim it.
const help = await preview({
  mode: 'docs-preview',
  build: { outDir },
  preview: { host: '127.0.0.1', port: Number(process.env.MAR_DOCS_PORT ?? 0), strictPort: true }
});
process.send(help.httpServer.address().port);
process.once('disconnect', () => void help.close());
