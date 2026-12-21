import { spawn } from 'node:child_process';
import { terminateProcessTree } from '../process-tree.js';

/** Own one installer, including bounded tree reclamation and any unresolved PID. */
export async function runInstallProcess(
  command: string,
  args: readonly string[],
  inherit: boolean,
  deadlineAt: number,
  stopSignal: AbortSignal,
  recordPid: (pid: number) => Promise<void>,
  env: NodeJS.ProcessEnv
): Promise<{
  readonly code: number | null;
  readonly signalled: boolean;
  readonly timedOut: boolean;
  readonly reclaimFailed: boolean;
  readonly pid?: number;
}> {
  if (stopSignal.aborted)
    return { code: null, signalled: true, timedOut: false, reclaimFailed: false };
  if (Date.now() >= deadlineAt)
    return { code: null, signalled: false, timedOut: true, reclaimFailed: false };
  return new Promise((resolveProcess) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: inherit ? 'inherit' : 'ignore',
      env,
      detached: process.platform !== 'win32'
    });
    const recorded = child.pid === undefined ? Promise.resolve() : recordPid(child.pid);
    let settled = false;
    let signalled = false;
    let timedOut = false;
    let reclaimed = false;
    let exited: { code: number | null } | undefined;
    let reapDeadline: NodeJS.Timeout | undefined;
    const reclaim = () => {
      if (timedOut || settled) return;
      timedOut = true;
      reapDeadline = setTimeout(() => finish(null, true), 10_000);
      void terminateProcessTree(child)
        .then(() => {
          reclaimed = true;
          if (exited !== undefined) finish(exited.code);
        })
        .catch(() => finish(null, true));
      if (process.platform !== 'win32' && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // Wait for exit or the bounded reclamation deadline.
          }
        }
      }
    };
    const deadline = setTimeout(reclaim, Math.max(0, deadlineAt - Date.now()));
    const stop = (): void => {
      if (signalled || settled) return;
      signalled = true;
      reclaim();
    };
    const finish = (code: number | null, reclaimFailed = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (reapDeadline !== undefined) clearTimeout(reapDeadline);
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      stopSignal.removeEventListener('abort', stop);
      if (reclaimFailed) child.unref();
      void recorded.then(() =>
        resolveProcess({
          code,
          signalled,
          timedOut: timedOut || Date.now() >= deadlineAt,
          reclaimFailed,
          ...(reclaimFailed && exited === undefined && child.pid !== undefined
            ? { pid: child.pid }
            : {})
        })
      );
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    stopSignal.addEventListener('abort', stop, { once: true });
    if (stopSignal.aborted) stop();
    child.on('error', () => {
      if (child.pid === undefined) finish(null);
    });
    child.once('exit', (code) => {
      exited = { code };
      if (!timedOut || reclaimed) finish(code);
    });
  });
}
