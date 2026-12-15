import type { ChildProcessWithoutNullStreams as Child } from 'node:child_process';
import { Socket } from 'node:net';
import { TOOL_EXECUTION_LIMITS as limits } from '../execution-limits.js';
import { isDeepStrictEqual } from 'node:util';
import type { LocalProcessSpawnRequest as Request } from '../../process/contracts.js';

// Idle pipes must not keep a CLI alive. Restore all references before use or cleanup.
function reference(child: Child, method: 'ref' | 'unref') {
  child[method]();
  for (const pipe of child.stdio) if (pipe instanceof Socket) pipe[method]();
}

interface Idle {
  request: Request;
  child: Child;
  timer: NodeJS.Timeout;
  remove: () => void;
}

// Only successful, quiescent processes from the direct executor can return.
// Each entry is exclusively leased or idle, never both. Idle entries retain no
// cancellation signal, invocation callbacks or tool bindings.
export class WorkerPool {
  readonly #idle = new Set<Idle>();
  // Keep retirement observable to Host disposal even after eviction or idle timeout.
  readonly #retiring = new Map<Promise<void>, string | undefined>();

  #retire(entry: Idle) {
    entry.remove();
    const { child } = entry;
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    this.#retiring.set(closed, entry.request.owner?.sessionId);
    void closed.then(() => this.#retiring.delete(closed));
    child.kill('SIGKILL');
  }

  // Prefer recently used owners: otherwise two old executions can prevent a
  // newly active execution from ever getting a warm worker.
  trim(active: number) {
    const capacity = Math.min(2, limits.codeMaxConcurrentCells - active);
    for (const entry of this.#idle) {
      if (this.#idle.size <= capacity) break;
      this.#retire(entry);
    }
  }

  take(request: Request) {
    for (const idle of this.#idle) {
      if (
        idle.request.owner?.sessionId !== request.owner?.sessionId ||
        idle.request.owner?.executionId !== request.owner?.executionId ||
        idle.request.cwd !== request.cwd ||
        !isDeepStrictEqual(idle.request.environment, request.environment)
      )
        continue;
      idle.remove();
      const { child } = idle;
      if (child.exitCode === null && child.signalCode === null && !child.killed) return child;
    }
  }

  release(request: Request, child: Child) {
    if (
      child.exitCode !== null ||
      child.signalCode !== null ||
      child.killed ||
      !child.stdin.writable ||
      !child.stdout.readable
    )
      return false;
    const { signal: _signal, ...launch } = request;
    const remove = () => {
      if (!this.#idle.delete(entry)) return;
      clearTimeout(entry.timer);
      child.off('exit', remove).off('error', discard);
      child.stdin.off('error', discard);
      child.stdout.off('data', discard);
      child.stderr.off('data', discard);
      reference(child, 'ref');
    };
    const discard = () => this.#retire(entry);
    const entry: Idle = { request: launch, child, remove, timer: setTimeout(discard, 15_000) };
    entry.timer.unref();
    child.once('exit', remove).once('error', discard);
    child.stdin.once('error', discard);
    child.stdout.once('data', discard);
    child.stderr.once('data', discard);
    this.#idle.add(entry);
    this.trim(0);
    reference(child, 'unref');
    return true;
  }

  async dispose(sessionId?: string) {
    for (const entry of this.#idle) {
      if (sessionId === undefined || entry.request.owner?.sessionId === sessionId)
        this.#retire(entry);
    }
    await Promise.all(
      [...this.#retiring]
        .filter(([, owner]) => sessionId === undefined || owner === sessionId)
        .map(([closed]) => closed)
    );
  }
}
