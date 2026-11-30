import type { Plugin } from 'vite';

// Vite puts its content-addressed outputs in assets/. Explicit
// fileName emissions do not have Rollup asset names and remain revisioned.
export function pwaBuildMetadata(prefix: '/'): Plugin {
  let serverBuild = false;
  return {
    name: 'mar-pwa-build-metadata',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      serverBuild = Boolean(config.build.ssr);
    },
    generateBundle(_options, bundle) {
      if (serverBuild) return;
      const immutable: string[] = [];
      const files: string[] = [];
      const modules = new Set<string>();
      // Office needs an online file read. Keep its exclusive renderer chunks and workers
      // out of the install path without removing any dependencies used by the app shell.
      const officeImports = new Set<string>();
      const officeAdapters = new Set<string>();
      for (const id of this.getModuleIds()) {
        if (!id.endsWith('/view/workspace/office-preview-renderer.ts')) continue;
        officeAdapters.add(id);
        for (const imported of this.getModuleInfo(id)?.dynamicallyImportedIds ?? []) {
          if (this.getModuleInfo(imported)?.dynamicImporters.every((importer) => importer === id)) {
            officeImports.add(imported);
          }
        }
      }
      const chunks = Object.values(bundle).filter((output) => output.type === 'chunk');
      const officeImporters = new Set(
        chunks.filter((chunk) => chunk.moduleIds.some((id) => officeAdapters.has(id)))
      );
      const officeTargets = new Set([...officeImporters].flatMap((chunk) => chunk.dynamicImports));
      const officeRoots = new Set(
        chunks
          .filter(
            (chunk) =>
              officeTargets.has(chunk.fileName) &&
              // Rollup may merge a dynamic entry into a shared chunk without a facade.
              ((chunk.facadeModuleId !== null && officeImports.has(chunk.facadeModuleId)) ||
                chunk.moduleIds.some((id) => officeImports.has(id)))
          )
          .map((chunk) => chunk.fileName)
      );
      function collect(roots: Iterable<string>, skipOfficeImports = false): Set<string> {
        const seen = new Set<string>();
        const pending = [...roots];
        for (const name of pending) {
          if (seen.has(name)) continue;
          seen.add(name);
          const output = bundle[name];
          if (output?.type !== 'chunk') continue;
          pending.push(...output.imports, ...output.referencedFiles);
          pending.push(
            ...output.dynamicImports.filter(
              (target) =>
                !skipOfficeImports || !officeImporters.has(output) || !officeRoots.has(target)
            )
          );
          const metadata = output.viteMetadata;
          if (metadata) pending.push(...metadata.importedAssets, ...metadata.importedCss);
        }
        return seen;
      }
      const officeResources = collect(officeRoots);
      const appResources = collect(
        chunks
          .filter((chunk) => chunk.isEntry || !officeResources.has(chunk.fileName))
          .map((chunk) => chunk.fileName),
        true
      );
      for (const output of Object.values(bundle)) {
        if (
          output.fileName.startsWith('assets/') &&
          (!officeResources.has(output.fileName) || appResources.has(output.fileName))
        ) {
          files.push(prefix + output.fileName);
        }
        if (output.type === 'chunk') {
          for (const id of output.moduleIds) modules.add(id);
          if (output.fileName.startsWith('assets/')) immutable.push(prefix + output.fileName);
        } else if (output.fileName.startsWith('assets/') && output.names.length > 0) {
          immutable.push(prefix + output.fileName);
        }
      }
      this.emitFile({
        type: 'asset',
        fileName: '.mar-pwa-build.json',
        source: JSON.stringify({ files, immutable, modules: [...modules] })
      });
    }
  };
}
