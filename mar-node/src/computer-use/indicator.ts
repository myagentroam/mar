import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { windowsIndicatorScript } from './indicator/windows.js';

/** Task-owned visible marker; the helper's stdin is its lifetime signal. */
export interface ComputerUseIndicator {
  close(): Promise<'closed' | 'lost' | 'cleanup-failed'>;
}

/** Starts the task marker only on desktops whose native backend supports it. */
export async function startComputerUseIndicator(
  runtimeDirectory: string
): Promise<ComputerUseIndicator | undefined> {
  const windows = process.platform === 'win32';
  const x11 =
    process.platform === 'linux' && process.env.DISPLAY?.trim() && !process.env.WAYLAND_DISPLAY;
  if (!windows && !x11 && process.platform !== 'darwin') return undefined;
  const command = windows ? 'powershell.exe' : join(runtimeDirectory, 'mar-computer-use-indicator');
  const args = windows
    ? [
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-EncodedCommand',
        Buffer.from(windowsIndicatorScript(), 'utf16le').toString('base64')
      ]
    : [];
  const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  let diagnostic = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    diagnostic = (diagnostic + chunk).slice(-800);
  });
  let closing = false;
  let exitedBeforeClose = false;
  let spawnError: Error | undefined;
  child.on('error', (error) => {
    spawnError = error;
  });
  child.once('exit', () => {
    exitedBeforeClose = !closing;
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise<boolean>((resolve) => {
    lines.on('line', (line) => {
      if (line === 'MAR_INDICATOR_READY') resolve(true);
    });
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    if (
      !(await Promise.race([
        ready,
        closed.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 10_000);
        })
      ]))
    ) {
      child.kill('SIGKILL');
      const exit = await closed;
      throw (
        spawnError ??
        new Error(`AI CONTROL helper did not become ready (${exit.signal ?? exit.code}).`, {
          cause: diagnostic.trim() || undefined
        })
      );
    }
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdout.resume();
  }
  let cleanup: ReturnType<ComputerUseIndicator['close']> | undefined;
  return {
    close: () =>
      (cleanup ??= (async () => {
        closing = true;
        child.stdin.end();
        // Reap only the marker, not the native Cua call; the task waits before releasing the lease.
        const timeout = setTimeout(() => child.kill('SIGKILL'), 2_000);
        try {
          const { code } = await closed;
          return exitedBeforeClose ? 'lost' : code === 0 ? 'closed' : 'cleanup-failed';
        } finally {
          clearTimeout(timeout);
        }
      })())
  };
}
