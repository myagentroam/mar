import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Compile once on Windows. The running adapter must never share its input pipe with a compiler.
export function buildKeys(directory) {
  compile(directory, 'app-keys.exe', 'app-keys.cs');
}

export function buildLauncher(directory) {
  compile(directory, 'node-launcher.exe', 'local-node/node-launcher.cs');
}

function compile(directory, output, source) {
  const compiler = join(
    process.env.SystemRoot,
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe'
  );
  execFileSync(
    compiler,
    [
      '/nologo',
      '/target:winexe',
      '/optimize+',
      '/out:' + join(directory, output),
      fileURLToPath(new URL('../src/main/' + source, import.meta.url))
    ],
    { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true }
  );
}
