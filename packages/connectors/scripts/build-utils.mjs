import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { build } from 'esbuild';

const bundledVoiceScripts = new Set(['voice-asr', 'voice-tts']);

/** Voice commands need embedded IPC and transport code; other package scripts are opaque bytes. */
export async function connectorScriptBytes({ packageId, sourcePath, targetPath, cwd }) {
  if (!bundledVoiceScripts.has(packageId) || !['.js', '.mjs'].includes(extname(sourcePath)))
    return await readFile(sourcePath);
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
