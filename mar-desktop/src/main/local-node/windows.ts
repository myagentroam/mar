import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { access, readFile, rm, writeFile } from 'node:fs/promises';
import { shell } from 'electron';
import type { Instance, Settings } from '../../local-node.ts';
import type { Operation, Platform } from './manager.ts';
import { archive, digest, published, runtime } from './runtime.ts';
const run = promisify(execFile);
const encoded = (source: string) => Buffer.from(source, 'utf16le').toString('base64');
/** Run only our fixed, bundled task adapter. No command, token or executable path from the workbench. */
export function windows(
  root: string
): Pick<Platform, 'task' | 'prepare' | 'published' | 'settings'> {
  const powershell = join(
    process.env.SystemRoot!,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand'];
  async function adapter(input: string) {
    const script = await readFile(join(__dirname, 'windows.ps1'), 'utf8');
    const source =
      "$request=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" +
      input +
      "'))|ConvertFrom-Json\n" +
      script;
    // Compact the bundled script on both paths so multiple Unicode roots fit Win32's command line.
    const payload = gzipSync(source).toString('base64');
    return encoded(
      `$ErrorActionPreference='Stop';$s=[IO.Compression.GZipStream]::new([IO.MemoryStream]::new([Convert]::FromBase64String('${payload}')),[IO.Compression.CompressionMode]::Decompress);& ([scriptblock]::Create([IO.StreamReader]::new($s).ReadToEnd()))`
    );
  }
  type Locations = { sid: string; base: string };
  let folders: Locations | undefined;
  async function locations(): Promise<Locations> {
    if (folders) return folders;
    const key = JSON.stringify({ op: 'locations' });
    const command = await adapter(Buffer.from(key).toString('base64'));
    const { stdout } = await run(powershell, [...args, command], {
      windowsHide: true,
      cwd: process.env.SystemRoot
    });
    const paths: Locations = JSON.parse(stdout.trim());
    folders = paths;
    return paths;
  }
  async function invoke(
    row: Instance,
    op: Operation | 'install' | 'settings' | 'cache',
    options: {
      settings?: Settings;
      setup?: string;
      erase?: boolean;
      zip?: string;
      repair?: boolean;
    } = {}
  ) {
    const { id, auto, server, roots, version, admin } = row;
    const input = Buffer.from(
      JSON.stringify({
        id,
        op,
        auto,
        server,
        roots: options.setup ? roots : undefined,
        nodeId: row.nodeId,
        version,
        admin,
        sid: (await locations()).sid,
        runtime,
        digest,
        ...options
      })
    ).toString('base64');
    const command = await adapter(input);
    const { stdout } = await run(powershell, [...args, command], {
      windowsHide: true,
      cwd: process.env.SystemRoot
    });
    if (op === 'status' || op === 'settings') return JSON.parse(stdout.trim());
  }
  const task: Platform['task'] = async (row, op, token, erase) => {
    if (op === 'logs' || op === 'data') {
      const dir = join(
        (await locations()).base,
        'instances',
        row.id,
        'data',
        op === 'logs' ? 'logs' : ''
      );
      if (await shell.openPath(dir)) throw Error('OPEN_FAILED');
      return { running: row.running };
    }
    const setup = token ? join(root, row.id, randomUUID() + '.registration') : undefined;
    try {
      if (setup)
        await writeFile(setup, JSON.stringify({ registrationToken: token }), {
          flag: 'wx',
          mode: 0o600
        });
      const result = await invoke(row, op, { setup, erase });
      return result ?? { running: op === 'start' };
    } finally {
      if (setup) await rm(setup, { force: true });
    }
  };
  return {
    task,
    published,
    async settings(row, settings) {
      return invoke(row, 'settings', { settings });
    },
    async prepare(row, signal, report, repair, writing) {
      const dir = (await locations()).base;
      const ready = await access(join(dir, runtime, 'node.exe')).then(
        () => true,
        () => false
      );
      report('runtime');
      let zip: string | undefined;
      if (!ready) {
        // Verify the staged archive before extraction.
        await invoke(row, 'cache');
        const cache = join(dir, 'cache');
        zip = await archive(cache, signal, report);
      }
      report('package');
      signal.throwIfAborted();
      writing();
      await invoke(row, 'install', { zip, repair });
    }
  };
}
