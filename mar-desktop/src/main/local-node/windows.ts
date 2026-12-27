import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { shell } from 'electron';
import type { Instance, Settings } from '../../local-node.ts';
import type { Operation, Platform } from './manager.ts';
import { archive, digest, published, runtime } from './runtime.ts';
const run = promisify(execFile);
const encoded = (source: string) => Buffer.from(source, 'utf16le').toString('base64');
/** Run only our fixed, bundled task adapter. No command, token or executable path from the workbench. */
export function windows(root: string): Pick<Platform, 'task' | 'prepare' | 'settings'> {
  const powershell = join(
    process.env.SystemRoot!,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand'];
  let owner: string | undefined;
  async function sid() {
    return (owner ??= (
      await run(
        powershell,
        [...args, encoded('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value')],
        { windowsHide: true }
      )
    ).stdout.trim());
  }
  async function base(row: Instance) {
    return row.admin
      ? join(process.env.ProgramFiles!, 'MyAgentRoam', 'Nodes', await sid())
      : join(process.env.LOCALAPPDATA!, 'MyAgentRoam', 'Node');
  }
  async function invoke(
    row: Instance,
    op: Operation | 'install' | 'settings',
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
        sid: await sid(),
        runtime,
        digest,
        ...options
      })
    ).toString('base64');
    const script = await readFile(join(__dirname, 'windows.ps1'), 'utf8');
    const source =
      "$request=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" +
      input +
      "'))|ConvertFrom-Json\n" +
      script;
    // Compact the bundled script on both paths so multiple Unicode roots fit Win32's command line.
    const payload = gzipSync(source).toString('base64');
    const command = encoded(
      `$ErrorActionPreference='Stop';$s=[IO.Compression.GZipStream]::new([IO.MemoryStream]::new([Convert]::FromBase64String('${payload}')),[IO.Compression.CompressionMode]::Decompress);& ([scriptblock]::Create([IO.StreamReader]::new($s).ReadToEnd()))`
    );
    let launchArgs = [...args, command];
    if (admin && op !== 'status') {
      launchArgs = [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ErrorActionPreference='Stop';$p=Start-Process -FilePath "$PSHOME\\powershell.exe" -ArgumentList '-NoProfile -NonInteractive -EncodedCommand ${command}' -Verb RunAs -Wait -PassThru;exit $p.ExitCode`
      ];
    }
    const { stdout } = await run(powershell, launchArgs, {
      windowsHide: true,
      cwd: process.env.SystemRoot
    });
    if (op === 'status') return JSON.parse(stdout.trim());
  }
  const task: Platform['task'] = async (row, op, token, erase) => {
    if (op === 'logs' || op === 'data') {
      const dir = join(await base(row), 'instances', row.id, 'data', op === 'logs' ? 'logs' : '');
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
    async settings(row, settings) {
      await invoke(row, 'settings', { settings });
    },
    async prepare(row, signal, report, repair) {
      const dir = await base(row);
      const ready = await access(join(dir, runtime, 'node.exe')).then(
        () => true,
        () => false
      );
      const cached = join(root, '..', 'cache');
      await mkdir(cached, { recursive: true });
      report('runtime');
      const zip = ready ? undefined : await archive(cached, signal, report);
      report('package');
      row.version = await published(row.version, signal);
      signal.throwIfAborted();
      if (row.admin) report('permission');
      await invoke(row, 'install', { zip, repair });
    }
  };
}
