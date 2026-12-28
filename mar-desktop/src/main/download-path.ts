import { linkSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, parse } from 'node:path';

/** Keep Electron's replace-on-completion behavior inside a private staging directory. */
export function stageDownload(directory: string, filename: string) {
  if (
    !filename ||
    basename(filename) !== filename ||
    /[\\/:]/.test(filename) ||
    filename === '.' ||
    filename === '..'
  )
    return;
  let staging: string;
  try {
    staging = mkdtempSync(join(directory, '.mar-'));
  } catch {
    return;
  }
  const path = join(staging, filename);
  function release() {
    try {
      unlinkSync(path);
    } catch {
      /* Electron removes cancelled downloads. */
    }
    try {
      rmdirSync(staging);
    } catch {
      /* Never recursively delete unexpected files. */
    }
  }
  // Redirected Downloads folders may not support hard links. Choose Save As before transfer.
  const probe = join(staging, filename.startsWith('.') ? 'probe' : '.probe');
  try {
    writeFileSync(path, '', { flag: 'wx' });
    linkSync(path, probe);
    unlinkSync(probe);
    unlinkSync(path);
  } catch {
    release();
    return;
  }
  return {
    path,
    release,
    complete() {
      const { name, ext } = parse(filename);
      try {
        for (let index = 0; ; index++) {
          const destination = join(directory, index ? `${name} (${index})${ext}` : filename);
          try {
            // Publish atomically without copying bytes or replacing a concurrent writer.
            linkSync(path, destination);
            return destination;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return;
          }
        }
      } finally {
        release();
      }
    }
  };
}
