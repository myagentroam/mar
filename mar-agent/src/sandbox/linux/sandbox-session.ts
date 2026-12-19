import { ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { PassThrough, Writable } from 'node:stream';
import type { LocalProcessExecutor, LocalProcessSpawnRequest } from '../../process/contracts.js';
import {
  snapshotRequest,
  prepareSandboxCommand,
  type compileBubblewrapPolicy
} from './bubblewrap-policy.js';
import { terminateSandboxChild } from './sandbox-process.js';
import { unavailable } from './sandbox-error.js';

type Policy = Awaited<ReturnType<typeof compileBubblewrapPolicy>>;
type ChildEvent =
  | ['spawn' | 'failed']
  | ['written', boolean]
  | ['stdout' | 'stderr', string]
  | ['end', 'stdout' | 'stderr']
  | ['exit' | 'close', number | null, NodeJS.Signals | null];
type Frame = [number, 'ready'] | [number, ...ChildEvent];
type Send = (action: string, value?: unknown) => void;

/** Adapt the executor's stdio and lifecycle events without ever exposing a guest PID to Host kill(). */
class SessionChild extends ChildProcess implements ChildProcessWithoutNullStreams {
  override readonly stdout = new PassThrough();
  override readonly stderr = new PassThrough();
  override readonly stdin = new Writable({
    write: (chunk: Buffer, _encoding, done) => {
      this.#written = done;
      this.sendFrame('write', chunk.toString('base64'));
    },
    final: (done) => {
      this.sendFrame('end');
      done();
    }
  });
  override readonly stdio: ChildProcessWithoutNullStreams['stdio'] = [
    this.stdin,
    this.stdout,
    this.stderr,
    undefined,
    undefined
  ];
  override exitCode: number | null = null;
  override signalCode: NodeJS.Signals | null = null;
  override killed = false;
  #started = false;
  #written: ((error?: Error | null) => void) | undefined;
  constructor(private readonly sendFrame: Send) {
    super();
    this.stdin.on('error', () => {});
  }
  signalTree(signal: NodeJS.Signals | number) {
    this.sendFrame('kill', signal);
    this.killed = true;
  }
  override kill(signal: NodeJS.Signals | number = 'SIGTERM') {
    if (this.exitCode !== null || this.signalCode !== null) return false;
    this.signalTree(signal);
    return true;
  }
  receive(...[event, value, signal]: ChildEvent) {
    switch (event) {
      case 'spawn':
        this.#started = true;
        this.emit('spawn');
        break;
      case 'written': {
        const done = this.#written;
        this.#written = undefined;
        done?.(value ? undefined : unavailable());
        break;
      }
      case 'stdout':
      case 'stderr': {
        const stream = this[event];
        if (stream.destroyed || stream.write(Buffer.from(value, 'base64'))) this.sendFrame(event);
        else {
          // A discarded pipe closes without drain. Release its outstanding chunk in either case.
          const resume = () => {
            stream.off('drain', resume).off('close', resume);
            this.sendFrame(event);
          };
          stream.once('drain', resume).once('close', resume);
        }
        break;
      }
      case 'end':
        this[value].end();
        break;
      case 'exit':
        if (!this.#started) this.emit('error', unavailable());
        this.exitCode = value;
        this.signalCode = signal;
        this.emit('exit', value, signal);
        break;
      case 'failed':
        this.#started = true;
        this.emit('error', unavailable());
        break;
      case 'close':
        this.#written?.(unavailable());
        this.#written = undefined;
        this.stdin.destroy();
        this.stdout.end();
        this.stderr.end();
        this.emit('close', value, signal);
        break;
    }
  }
}

/** One private launch channel for a single immutable Bubblewrap mount and namespace set. */
export class SandboxSession implements LocalProcessExecutor {
  readonly #children = new Map<number, SessionChild>();
  readonly #ready = Promise.withResolvers<void>();
  readonly #closed = Promise.withResolvers<void>();
  #next = 0;
  #closing = false;
  get closed() {
    return this.#closing;
  }
  constructor(
    private readonly worker: ChildProcessWithoutNullStreams,
    private readonly policy: Policy
  ) {
    worker.stderr.resume();
    worker.stdin.on('error', () => void this.dispose());
    worker.once('error', () => void this.dispose());
    // Stop admission at exit, but keep draining the final command frames until close.
    worker.once('exit', () => this.#stopAdmission());
    worker.once('close', () => {
      this.#closing = true;
      this.#ready.reject(unavailable());
      for (const child of this.#children.values()) {
        if (child.exitCode === null && child.signalCode === null)
          child.receive('exit', null, 'SIGKILL');
        child.receive('close', child.exitCode, child.signalCode);
      }
      this.#children.clear();
      this.#closed.resolve();
    });
    createInterface({ input: worker.stdout }).on('line', (line) => {
      // A killed worker can leave a final, partial line. Never parse it as a command result.
      let message: Frame;
      try {
        message = JSON.parse(line);
      } catch {
        void this.dispose();
        return;
      }
      const [id, ...frame] = message;
      if (frame[0] === 'ready') this.#ready.resolve();
      else {
        const child = this.#children.get(id);
        if (frame[0] === 'close') this.#children.delete(id);
        child?.receive(...frame);
      }
    });
  }
  async ready(signal?: AbortSignal) {
    const abort = () => void this.dispose();
    const deadline = AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]);
    deadline.addEventListener('abort', abort, { once: true });
    try {
      if (deadline.aborted) abort();
      await this.#ready.promise;
      if (this.closed) throw unavailable();
      return this;
    } catch (error) {
      await this.dispose();
      signal?.throwIfAborted();
      throw error;
    } finally {
      deadline.removeEventListener('abort', abort);
    }
  }
  async spawn(request: LocalProcessSpawnRequest) {
    request.signal?.throwIfAborted();
    request = snapshotRequest(request);
    const { profile, mounts, runtimeMounts } = this.policy;
    const { command, cwd, env } = await prepareSandboxCommand(
      profile,
      mounts,
      runtimeMounts,
      request
    );

    request.signal?.throwIfAborted();
    if (this.closed) throw unavailable();
    const id = ++this.#next;
    const send: Send = (action, data) => {
      if (!this.closed) this.worker.stdin.write(JSON.stringify([id, action, data]) + '\n');
    };
    const child = new SessionChild(send);
    this.#children.set(id, child);
    send('start', { command, cwd, env });
    return child;
  }
  #stopAdmission() {
    if (this.#closing) return;
    this.#closing = true;
    // A pooled worker may outlive the launcher until its pipes close.
    for (const child of this.#children.values()) child.stdin.end();
  }
  dispose() {
    if (!this.#closing) {
      this.#stopAdmission();
      terminateSandboxChild(this.worker, true);
    }
    return this.#closed.promise;
  }
}
