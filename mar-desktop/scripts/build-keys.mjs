import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Compile once on Windows. The running adapter must never share its input pipe with a compiler.
export function buildKeys(directory) {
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
      '/target:library',
      '/optimize+',
      '/out:' + join(directory, 'app-keys.dll'),
      fileURLToPath(new URL('../src/main/app-keys.cs', import.meta.url))
    ],
    { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true }
  );
}
