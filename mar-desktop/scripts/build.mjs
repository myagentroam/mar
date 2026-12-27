import { iconShapes } from '@myagentroam/mar-ui/icon-shapes';
import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
await mkdir('dist', { recursive: true });
await build({
  entryPoints: {
    main: 'src/main/main.ts',
    remote: 'src/preload/remote.ts',
    local: 'src/preload/local.ts'
  },
  bundle: true,
  platform: 'node',
  external: ['electron'],
  outdir: 'dist',
  outExtension: { '.js': '.cjs' }
});
const documentIcon =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round">' +
  iconShapes.document +
  '</svg>';
await build({
  entryPoints: ['src/local/page.ts'],
  bundle: true,
  outdir: 'dist',
  define: {
    DOCUMENT_ICON: JSON.stringify('data:image/svg+xml,' + encodeURIComponent(documentIcon))
  }
});
for (const file of ['index.html', 'style.css', 'frame.html', 'frame.css'])
  await copyFile('src/local/' + file, 'dist/' + file);
await copyFile(
  createRequire(import.meta.url).resolve('@myagentroam/mar-ui/theme.css'),
  'dist/theme.css'
);
