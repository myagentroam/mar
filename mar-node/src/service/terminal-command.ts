import type { TerminalManager } from '../terminal.js';
import type { NodeWorkspace } from '../workspace/contracts.js';

/** A single command attachment; command setup and process teardown stay in TerminalManager. */
export async function runTerminalCommand(
  manager: TerminalManager,
  workspace: NodeWorkspace,
  command: string,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const { id } = manager.openCommand(
    {
      workspaceId: workspace.id,
      cwd: workspace.path,
      environment: { MAR_CTL_CONTEXT_REQUIRED: '1' }
    },
    command
  );
  let detach: (() => void) | undefined;
  const output = { stdout: [] as Buffer[], stderr: [] as Buffer[], truncated: false };
  let bytes = 0;
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const abort = () => reject(new Error('REQUEST_CANCELLED'));
  const timeout = setTimeout(() => reject(new Error('TERMINAL_COMMAND_TIMEOUT')), 10000);
  signal?.addEventListener('abort', abort, { once: true });
  const release = manager.onFrame((frame) => {
    if (frame.terminalId !== id) return;
    if (frame.type === 'error') reject(new Error(frame.code));
    if (frame.type === 'exit') {
      if (frame.exitCode === null) reject(new Error('TERMINAL_CLOSED'));
      else resolve(frame.exitCode);
    }
    if (frame.type === 'output') {
      const part = frame.data.subarray(0, 65536 - bytes);
      bytes += part.length;
      output.truncated ||= part.length < frame.data.length;
      if (part.length) output[frame.stream ?? 'stdout'].push(Buffer.from(part));
    }
  });
  try {
    const attachment = manager.authorizeAttach({ terminalId: id, afterSequence: 0 });
    detach = () => manager.detach(attachment.attachmentId);
    manager.startCommand(id);
    void manager
      .acceptFrame(attachment.attachmentId, { type: 'eof', terminalId: id })
      .catch(reject);
    const exitCode = await promise;
    return {
      exitCode,
      stdout: Buffer.concat(output.stdout).toString('utf8'),
      stderr: Buffer.concat(output.stderr).toString('utf8'),
      truncated: output.truncated
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
    release();
    detach?.();
    await manager.close(id);
  }
}
