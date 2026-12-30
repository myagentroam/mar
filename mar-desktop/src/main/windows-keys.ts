import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The bundled adapter receives numeric registration IDs and virtual keys only.
// EOF also tears down the native registrations on an unexpected host exit.
export function windowsKeys(lost: () => void, resources = __dirname) {
  let child: ChildProcessWithoutNullStreams | undefined,
    serial = 0;
  const entries = new Map<
    number,
    { key: string; fire: () => void; done?: (ok: boolean) => void }
  >();
  const releases = new Map<number, () => void>();
  function finishReleases() {
    for (const resolve of releases.values()) resolve();
    releases.clear();
  }
  function deadline(worker: ChildProcessWithoutNullStreams) {
    return setTimeout(() => {
      if (worker === child) {
        dispose();
        lost();
      }
    }, 10000);
  }
  function start() {
    const exe = join(
      process.env.SystemRoot!,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    const script = readFileSync(join(resources, 'app-keys.ps1'), 'utf8');
    const worker = spawn(
      exe,
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64')
      ],
      {
        windowsHide: true,
        env: {
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          PATH: process.env.PATH,
          MAR_DESKTOP_PID: String(process.pid)
        }
      }
    );
    function failed() {
      if (child !== worker) return;
      child = undefined;
      worker.kill();
      finishReleases();
      for (const e of entries.values()) e.done?.(false);
      entries.clear();
      lost();
    }
    worker.on('error', failed);
    worker.once('exit', failed);
    worker.stdin.on('error', failed);
    worker.stderr.resume();
    createInterface({ input: worker.stdout }).on('line', (line) => {
      if (worker !== child) return;
      const [kind, num] = line.split(' '),
        id = Number(num),
        entry = entries.get(id);
      if (kind === 'released') {
        releases.get(id)?.();
        releases.delete(id);
        return;
      }
      if (!entry) return;
      if (kind === 'key') {
        entry.fire();
        return;
      }
      if (kind !== 'ok') entries.delete(id);
      entry.done?.(kind === 'ok');
      delete entry.done;
    });
    return worker;
  }
  function dispose() {
    const worker = child;
    child = undefined;
    for (const e of entries.values()) e.done?.(false);
    entries.clear();
    worker?.stdin.end();
    worker?.kill();
    finishReleases();
  }
  return {
    dispose,
    register(key: string, fire: () => void) {
      const code =
        key.charCodeAt(key.length - 1) +
        (key.includes('Alt+') ? 256 : 0) +
        (key.includes('Ctrl+') ? 512 : 0) +
        (key.includes('Shift+') ? 1024 : 0);
      child ??= start();
      const worker = child;
      do {
        serial = (serial % 0xbfff) + 1;
      } while (entries.has(serial) || releases.has(serial));
      const id = serial;
      return new Promise<boolean>((resolve) => {
        const timeout = deadline(worker);
        entries.set(id, {
          key,
          fire,
          done(ok) {
            clearTimeout(timeout);
            resolve(ok);
          }
        });
        worker.stdin.write(id + ' ' + code + '\n');
      });
    },
    unregister(key: string) {
      for (const [id, e] of entries)
        if (e.key === key) {
          entries.delete(id);
          e.done?.(false);
          const worker = child;
          if (!worker) return;
          return new Promise<void>((resolve) => {
            const timeout = deadline(worker);
            releases.set(id, () => {
              clearTimeout(timeout);
              resolve();
            });
            worker.stdin.write(id + ' 0\n');
          });
        }
    }
  };
}
