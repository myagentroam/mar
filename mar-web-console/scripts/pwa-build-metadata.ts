import { distributionModules } from '@myagentroam/web-core/build/third-party-notices';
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
      // Office needs an online file read. Cut the three lazy provider entries from
      // the install graph; dependencies also reachable from the shell stay cached.
      const chunks = Object.values(bundle).filter((output) => output.type === 'chunk');
      const officeRoots = new Set(
        chunks
          .filter(
            (chunk) =>
              chunk.facadeModuleId !== null &&
              /\/file-preview\/src\/providers\/(?:Docx|Xlsx|Pptx)Preview\.vue$/u.test(
                chunk.facadeModuleId
              )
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
              (target) => !skipOfficeImports || !officeRoots.has(target)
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
          for (const id of distributionModules(output.moduleIds, (id) => this.getModuleInfo(id)))
            modules.add(id);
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
