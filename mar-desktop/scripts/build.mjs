import { buildKeys, buildLauncher } from './build-keys.mjs';
import { iconShapes } from '@myagentroam/mar-ui/icon-shapes';
import { build } from 'esbuild';
import { build as buildLocalPage } from 'vite';
import { pathToFileURL } from 'node:url';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
await mkdir('dist', { recursive: true });
if (process.platform === 'win32') {
  buildKeys('dist');
  buildLauncher('dist');
}
await rm('dist/app-keys.dll', { force: true });
await rm('dist/first-paint.cjs', { force: true });
for (const ext of ['html', 'css']) await rm('dist/frame.' + ext, { force: true });
await build({
  entryPoints: {
    main: 'src/main/main.ts',
    popup: 'src/preload/popup.ts',
    remote: 'src/preload/remote.ts',
    file: 'src/preload/file.ts',
    external: 'src/preload/external.ts',
    local: 'src/preload/local.ts'
  },
  bundle: true,
  platform: 'node',
  define: {
    MENU_ICONS: JSON.stringify(
      Object.fromEntries(
        'undo redo copy paste clear keyboard link image refresh connection node power external-link search subtract plus'
          .split(' ')
          .map((key) => [key, iconShapes[key === 'redo' ? 'undo' : key]])
      )
    )
  },
  external: ['electron'],
  outdir: 'dist',
  outExtension: { '.js': '.cjs' }
});
function maskIcon(name) {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round">' +
    iconShapes[name] +
    '</svg>';
  return JSON.stringify('data:image/svg+xml,' + encodeURIComponent(svg));
}
// Share the workspace's Vue toolchain. The local page has no remote assets or runtime compiler.
const web = createRequire(new URL('../../packages/web-core/package.json', import.meta.url));
const { default: vue } = await import(pathToFileURL(web.resolve('@vitejs/plugin-vue')).href);
await buildLocalPage({
  configFile: false,
  publicDir: false,
  plugins: [vue()],
  build: {
    emptyOutDir: false,
    cssCodeSplit: false,
    target: 'esnext',
    rollupOptions: {
      input: 'src/local/page.ts',
      output: {
        format: 'iife',
        entryFileNames: 'page.js',
        assetFileNames: 'page.[ext]',
        inlineDynamicImports: true
      }
    }
  },
  define: {
    NODE_ICONS: JSON.stringify(
      Object.fromEntries(
        [
          'edit',
          'close',
          'folder',
          'refresh',
          'copy',
          'plus',
          'back',
          'chevron-right',
          'check',
          'stop',
          'play',
          'document'
        ].map((name) => [name, iconShapes[name]])
      )
    ),
    CLOSE_ICON: maskIcon('close'),
    FOLDER_ICON: maskIcon('folder-open'),
    DOCUMENT_ICON: maskIcon('document')
  }
});
// Menu controls live in an isolated WebContents, not in the workbench document.
await buildLocalPage({
  configFile: false,
  publicDir: false,
  plugins: [vue()],
  build: {
    emptyOutDir: false,
    cssCodeSplit: false,
    target: 'esnext',
    rollupOptions: {
      input: 'src/local/popup-tooltips.ts',
      output: {
        format: 'iife',
        entryFileNames: 'popup-tooltips.js',
        assetFileNames: 'popup-tooltips.[ext]',
        inlineDynamicImports: true
      }
    }
  }
});
await copyFile('src/main/local-node/windows.ps1', 'dist/windows.ps1');
await copyFile('../packages/web-core/src/assets/logo-icon.png', 'dist/logo.png');
for (const file of ['index.html', 'style.css', 'popup.html', 'popup.css'])
  await copyFile('src/local/' + file, 'dist/' + file);
await copyFile(
  createRequire(import.meta.url).resolve('@myagentroam/mar-ui/theme.css'),
  'dist/theme.css'
);

await copyFile(
  createRequire(import.meta.url).resolve('@myagentroam/mar-ui/surface-chrome.css'),
  'dist/surface-chrome.css'
);

await copyFile('../packages/mar-ui/styles/native-actions.css', 'dist/native-actions.css');
