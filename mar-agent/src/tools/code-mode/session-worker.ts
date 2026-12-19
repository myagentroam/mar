import type { ChildProcessWithoutNullStreams as Child } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { isDeepStrictEqual } from 'node:util';
import { AgentError } from '../../error.js';
import {
  codeModeRecency,
  type CodeModeStateEntry,
  type CodeModeStateMutation
} from '../../session/code-state.js';
import type { LocalProcessSpawnRequest } from '../../process/contracts.js';
import type { ToolExecutionContext } from '../contracts.js';
import { TOOL_EXECUTION_LIMITS as limits } from '../execution-limits.js';

type Mode = NonNullable<ToolExecutionContext['codeMode']>;
type Listener = {
  receive(frame: Record<string, unknown>, bytes: number): void;
  fail(error: unknown): void;
};

// Exactly one decoder and checkpoint chain per process. Leases own all other
// resources, in particular tool permissions, cancellation and output budgets.
export class SessionWorker {
  // Retain only the last acknowledged state, never a request or a tool binding.
  // A clear, rollback or external change must invalidate even a warm runtime.
  static readonly #warm = new WeakMap<
    Child,
    { entries: readonly CodeModeStateEntry[]; order: readonly string[] | undefined }
  >();
  #order: readonly string[] | undefined;
  #cacheable: boolean;
  // The first waiter may be cancelled before sending anything. Keep the
  // snapshot paired with the commit baseline until a start frame is queued.
  initialState?: {
    state: readonly CodeModeStateEntry[];
    stateRecency: readonly string[] | undefined;
    reload: true;
  };
  readonly listeners = new Map<string, Listener>();

  readonly request: LocalProcessSpawnRequest;
  #stderr = '';
  #buffer = '';
  #decoder = new StringDecoder('utf8');
  #writes = Promise.resolve();
  #failure?: unknown;
  #expected: readonly CodeModeStateEntry[];
  reusable = true;
  users = 0;
  constructor(
    readonly child: Child,
    request: LocalProcessSpawnRequest,
    cacheable: boolean,
    state: readonly CodeModeStateEntry[] | undefined,
    order: readonly string[] | undefined
  ) {
    this.request = request;
    this.#expected = state ?? [];
    this.#order = order;
    this.#cacheable = cacheable;
    const previous = SessionWorker.#warm.get(child);
    if (
      state !== undefined &&
      (!previous ||
        !isDeepStrictEqual(previous.entries, state) ||
        !isDeepStrictEqual(previous.order, order))
    )
      this.initialState = { state, stateRecency: order, reload: true };
    SessionWorker.#warm.delete(child);

    child.once('exit', this.#exit).once('error', this.#error).once('close', this.#close);
    child.stdout.on('data', this.#data);
    child.stderr.on('data', this.#diagnostic);
    child.stdin.on('error', this.#fatal);
  }

  #diagnostic = (chunk: Buffer) => {
    this.#stderr = (this.#stderr + chunk.toString('utf8')).slice(-4096);
  };
  #exit = (code: number | null, signal: NodeJS.Signals | null) => {
    this.#fatal(
      new AgentError(
        'MAR_AGENT_CODE_FAILED',
        `Code Mode exited with ${signal ?? code}. ${this.#stderr}`.trim()
      )
    );
  };
  #error = (error: Error) => {
    this.#fatal(error);
  };
  #fatal = (error: unknown) => {
    this.reusable = false;
    this.#failure ??= error;
    for (const listener of this.listeners.values()) listener.fail(this.#failure);
  };
  #data = (chunk: Buffer) => {
    try {
      this.#buffer += this.#decoder.write(chunk);
      let end;
      while ((end = this.#buffer.indexOf('\n')) >= 0) {
        const line = this.#buffer.slice(0, end);
        this.#buffer = this.#buffer.slice(end + 1);
        const bytes = Buffer.byteLength(line) + 1;
        if (bytes > limits.codeMaxFrameBytes)
          throw new AgentError('MAR_AGENT_TOOL_OUTPUT_LIMIT', 'Code Mode frame too large.');
        const frame = JSON.parse(line);
        const listener = this.listeners.get(frame?.lease);
        if (!listener)
          throw new AgentError('MAR_AGENT_CODE_PROTOCOL_ERROR', 'Unexpected cell lease.');
        listener.receive(frame, bytes);
      }
      if (Buffer.byteLength(this.#buffer) > limits.codeMaxFrameBytes)
        throw new AgentError('MAR_AGENT_TOOL_OUTPUT_LIMIT', 'Code Mode frame too large.');
    } catch (error) {
      this.#fatal(
        error instanceof AgentError
          ? error
          : new AgentError('MAR_AGENT_CODE_PROTOCOL_ERROR', 'Invalid worker frame.')
      );
    }
  };
  attach(lease: string, listener: Listener) {
    this.listeners.set(lease, listener);
    if (this.#failure) listener.fail(this.#failure);
  }
  commit(mode: Mode, changes: CodeModeStateMutation[], touches: string[]) {
    // A later cell may finish first. Its delta includes all preceding live
    // changes, so advance the compare-and-swap baseline in wire order.
    this.#writes = this.#writes.then(async () => {
      if (this.#failure) throw this.#failure;
      if (mode.commitState && (changes.length || touches.length)) {
        const next = await mode.commitState(changes, touches, this.#expected);
        if (next) {
          // A stale read returns the store's current entries, not a snapshot
          // loaded by this runtime. Keep the old CAS baseline for live writers.
          if (!changes.length && !isDeepStrictEqual(next, this.#expected)) {
            this.reusable = false;
            return;
          }
          const permutation = codeModeRecency(next, this.#order, touches);
          this.#order = permutation?.map((i) => next[i]!.key);
          this.#expected = next;
        } else this.#cacheable = false;
      }
    });
    void this.#writes.catch(this.#fatal);
    return this.#writes;
  }
  // A failed spawn can emit error and close without ever emitting exit.
  #closed = false;
  #close = () => {
    this.#closed = true;
  };
  waitForExit() {
    const child = this.child;
    if (this.#closed || child.exitCode !== null || child.signalCode !== null)
      return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        child.off('exit', done).off('close', done);
        resolve();
      };
      child.once('exit', done).once('close', done);
    });
  }
  detach() {
    const c = this.child;
    c.off('exit', this.#exit).off('error', this.#error).off('close', this.#close);

    c.stdout.off('data', this.#data);
    c.stderr.off('data', this.#diagnostic);
    c.stdin.off('error', this.#fatal);
    if (this.reusable && this.#cacheable)
      SessionWorker.#warm.set(c, { entries: this.#expected, order: this.#order });
    return this.reusable && !this.#buffer && !this.#stderr;
  }
}
