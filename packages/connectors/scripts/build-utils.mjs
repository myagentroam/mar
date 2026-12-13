import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { build } from 'esbuild';

/** Bundle declared ES module entry points with their dependencies; copy other scripts verbatim. */
export async function connectorScriptBytes({ sourcePath, targetPath, cwd }) {
  if (extname(sourcePath) !== '.mjs') return await readFile(sourcePath);
  const result = await build({
    entryPoints: [sourcePath],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    write: false,
    packages: 'bundle',
    sourcemap: false,
    legalComments: 'none',
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
    },
    outfile: targetPath,
    absWorkingDir: cwd,
    external: ['node:*']
  });
  return result.outputFiles[0].contents;
}
