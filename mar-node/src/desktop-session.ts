import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { NodeCapabilities } from '@myagentroam/protocol';

type DesktopSession = NonNullable<NonNullable<NodeCapabilities['metadata']>['desktopSession']>;

const exec = promisify(execFile);
type ProbeCommand = (
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv
) => Promise<{ stdout: string }>;
const run: ProbeCommand = (file, args, env) =>
  exec(file, args, { env, timeout: 3_000, maxBuffer: 256 * 1024, windowsHide: true });

/** Observes the Node's inherited desktop context without capturing or sending input. */
export async function detectDesktopSession(
  platform = process.platform,
  env = process.env,
  command: ProbeCommand = run,
  signal?: AbortSignal
): Promise<DesktopSession> {
  try {
    if (platform === 'win32') {
      // The child inherits the Node's window station and session, unlike a lookup of the console user.
      const { stdout } = await command(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[Console]::WriteLine([Environment]::UserInteractive -and ((Get-Process -Id $PID).SessionId -ne 0))'
        ],
        env
      );
      if (stdout.trim() === 'True') return 'AVAILABLE';
      if (stdout.trim() === 'False') return 'UNAVAILABLE';
      return 'UNKNOWN';
    }
    if (platform === 'darwin') {
      const { stdout } = await command('/bin/launchctl', ['managername'], env);
      const context = stdout.trim();
      if (context === 'Aqua') return 'AVAILABLE';
      return ['System', 'Background', 'LoginWindow', 'StandardIO'].includes(context)
        ? 'UNAVAILABLE'
        : 'UNKNOWN';
    }
    if (platform !== 'linux') return 'UNKNOWN';

    const x11 = env['DISPLAY']
      ? await checkDisplay('xdpyinfo', ['-display', env['DISPLAY']], env, command)
      : 'UNAVAILABLE';
    if (x11 === 'AVAILABLE' || signal?.aborted) return x11;
    // An inherited socket descriptor is not proof that a child can reach the display.
    if (env['WAYLAND_SOCKET']) return 'UNKNOWN';
    const hasWayland =
      env['WAYLAND_DISPLAY'] ||
      env['XDG_SESSION_TYPE'] === 'wayland' ||
      (env['XDG_RUNTIME_DIR'] && !env['DISPLAY']);
    if (!hasWayland) return x11;
    const wayland = await checkDisplay('wayland-info', [], env, command);
    return wayland === 'UNAVAILABLE' ? x11 : wayland;
  } catch {
    return 'UNKNOWN';
  }
}

async function checkDisplay(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  command: ProbeCommand
): Promise<DesktopSession> {
  try {
    await command(file, args, env);
    return 'AVAILABLE';
  } catch (error) {
    // A completed probe can reject a desktop; a missing tool or timeout cannot.
    const code: unknown = (error as NodeJS.ErrnoException | undefined)?.code;
    return typeof code === 'number' ? 'UNAVAILABLE' : 'UNKNOWN';
  }
}
