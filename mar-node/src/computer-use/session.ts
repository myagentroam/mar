import { randomUUID } from 'node:crypto';
import { ComputerUseCaptureFiles } from './capture-files.js';
import {
  ComputerUseError,
  type ComputerUseInput,
  type ComputerUseResult,
  type ComputerUseTaskResult,
  type ComputerUseWaitInput,
  type ScriptRunResult
} from './contracts.js';

/**
 * Session-owned desktop state.
 *
 * Ownership: exactly one task slot per binding, its deadline and stop signal,
 * the published result, binding-scoped capture files and the warm adapter. It never
 * loads a Driver, never keeps a desktop frame between calls, and never decides
 * how a request should be solved: the whole plan is the caller's `code`.
 *
 * Stop contract: a stop only prevents the next dispatch. A call already handed
 * to the Driver is awaited to its own receipt, because the desktop is not
 * transactional and a discarded receipt would hide real input. There is no
 * adapter-side timer or abort racing a native call.
 */

/** Narrow adapter surface the Session needs; the Cua adapter implements it. */
export interface ComputerAdapter {
  /** Prepares the Session Driver and performs any platform-specific desktop checks. */
  validateDesktop(): Promise<void>;
  /** Runs one script body against the same Driver handle as every other task. */
  runScript(input: {
    readonly code: string;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
    readonly createCaptureDirectory: () => Promise<string>;
  }): Promise<ScriptRunResult>;
  close(): Promise<void>;
}

type TaskCompletion = { result: ComputerUseResult } | { error: unknown };
interface ComputerUseTask {
  readonly id: string;
  readonly stop: AbortController;
  readonly completion: Promise<TaskCompletion>;
  settled?: TaskCompletion;
}

/** Serializes Computer Use tasks on this Node, not Runs or CLI attachments. */
export class ComputerUseDesktopLeaseService {
  #acquiredAt: number | undefined;

  acquire(): () => void {
    if (this.#acquiredAt !== undefined)
      throw new ComputerUseError(
        'DESKTOP_BUSY',
        `Another Computer Use task has held the desktop since ${new Date(this.#acquiredAt).toISOString()}.`
      );
    this.#acquiredAt = Date.now();
    return () => {
      this.#acquiredAt = undefined;
    };
  }
}

export class ComputerUseSessionResources {
  readonly #captureFiles = new ComputerUseCaptureFiles();
  #runtimeGeneration = 1;
  #runId: string | undefined;
  #closed = false;
  #bindingClose: (() => Promise<void>) | undefined;
  #closePromise: Promise<void> | undefined;
  #cleanupError: Error | undefined;
  #task: ComputerUseTask | undefined;
  #bindingStop = new AbortController();
  #unsubscribeExecution: (() => void) | undefined;
  #adapter: ComputerAdapter | undefined;

  constructor(
    private readonly runtimeDirectory: string,
    private readonly lease: ComputerUseDesktopLeaseService,
    private readonly createAdapter: (runtimeDirectory: string) => ComputerAdapter
  ) {}

  attach(runId: string, signal?: AbortSignal): void {
    if (this.#cleanupError !== undefined) throw this.#cleanupError;
    if (this.#closed)
      throw new ComputerUseError('COMPUTER_UNAVAILABLE', 'Computer Use resources are closed.');
    if (this.#runId !== undefined)
      throw new ComputerUseError(
        'COMPUTER_SESSION_BUSY',
        'Computer Use Session resources are already attached to another Run.'
      );
    this.#runId = runId;
    this.#task = undefined;
    this.#bindingStop = new AbortController();
    const abort = () => {
      this.#bindingStop.abort();
      if (this.#task !== undefined && this.#task.settled === undefined) this.#task.stop.abort();
    };
    signal?.addEventListener('abort', abort, { once: true });
    this.#unsubscribeExecution = () => signal?.removeEventListener('abort', abort);
    if (signal?.aborted) abort();
  }

  async detach(runId: string): Promise<void> {
    if (this.#runId !== runId) return;
    this.#bindingStop.abort();
    this.#unsubscribeExecution?.();
    this.#unsubscribeExecution = undefined;
    if (this.#task !== undefined && this.#task.settled === undefined) this.#task.stop.abort();
    await this.#task?.completion;
    // A Run can reuse files across calls. A warm Driver must not keep them after detach.
    try {
      await this.#captureFiles.close();
    } catch (cause) {
      this.#cleanupError ??= new ComputerUseError(
        'COMPUTER_CLEANUP_FAILED',
        'Temporary Computer Use screenshot cleanup failed.',
        { cause }
      );
    }
    if (this.#cleanupError !== undefined) throw this.#cleanupError;
    if (this.#closed) return;
    this.#task = undefined;
    this.#runId = undefined;
    this.#bindingClose = undefined;
  }

  setBindingClose(close: () => Promise<void>): void {
    this.#bindingClose = close;
  }

  async call(input: ComputerUseInput, signal: AbortSignal): Promise<ComputerUseTaskResult> {
    const runId = this.#assertBound();
    if (signal.aborted)
      throw new ComputerUseError('COMPUTER_UNAVAILABLE', 'Computer Use call was cancelled.');
    if (this.#cleanupError !== undefined) throw this.#cleanupError;
    if (this.#task !== undefined && this.#task.settled === undefined)
      throw new ComputerUseError('COMPUTER_SESSION_BUSY', 'Computer Use is already executing.');
    const releaseDesktop = this.lease.acquire();
    const stop = new AbortController();
    const abort = () => stop.abort();
    signal.addEventListener('abort', abort, { once: true });
    const task: ComputerUseTask = {
      id: `cu_${randomUUID()}`,
      stop,
      // Admission is synchronous; preparation and every failure belong to this slot.
      completion: Promise.resolve()
        .then(() => this.#execute(input, stop.signal, runId))
        // Only task completion releases the desktop, never yield, poll or cancel.
        .finally(releaseDesktop)
        .then(
          (result) => (task.settled = { result }),
          (error: unknown) => (task.settled = { error })
        )
    };
    this.#task = task;
    try {
      return await this.#waitTask(task, input.yieldMs);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  async wait(input: ComputerUseWaitInput, signal: AbortSignal): Promise<ComputerUseTaskResult> {
    this.#assertBound();
    if (signal.aborted) throw waitCancelled();
    const task = this.#task;
    if (task === undefined || task.id !== input.taskId)
      throw new ComputerUseError(
        'COMPUTER_TASK_NOT_FOUND',
        'The task is not available in this binding.'
      );
    if (input.action === 'cancel' && task.settled === undefined) task.stop.abort();
    return this.#waitTask(task, input.yieldMs, signal);
  }

  #assertBound(): string {
    if (this.#closed || this.#runId === undefined || this.#bindingStop.signal.aborted)
      throw new ComputerUseError('COMPUTER_UNAVAILABLE', 'Computer Use binding is closed.');
    return this.#runId;
  }

  async #waitTask(
    task: ComputerUseTask,
    yieldMs?: number,
    signal?: AbortSignal
  ): Promise<ComputerUseTaskResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      if (task.settled === undefined && yieldMs !== 0) {
        const waits: Promise<unknown>[] = [task.completion];
        if (yieldMs !== undefined)
          waits.push(
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, yieldMs);
            })
          );
        if (signal !== undefined)
          waits.push(
            new Promise<never>((_, reject) => {
              onAbort = () => reject(waitCancelled());
              signal.addEventListener('abort', onAbort, { once: true });
              if (signal.aborted) onAbort();
            })
          );
        await Promise.race(waits);
      }
      if (this.#task !== task)
        throw new ComputerUseError(
          'COMPUTER_TASK_NOT_FOUND',
          'The task is no longer available in this binding.'
        );
      if (task.settled === undefined)
        return { taskId: task.id, status: task.stop.signal.aborted ? 'STOPPING' : 'RUNNING' };
      if ('error' in task.settled) throw task.settled.error;
      return { ...task.settled.result, taskId: task.id, status: 'COMPLETED' };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
    }
  }

  async #execute(
    input: ComputerUseInput,
    signal: AbortSignal,
    runId: string
  ): Promise<ComputerUseResult> {
    // A stop before dispatch is a normal termination, not an error: nothing ran
    // and nothing could have changed on the desktop. The same answer covers a
    // stop during admission, during desktop validation and during adapter
    // preparation, so callers never have to tell those apart.
    if (this.#stopped(signal, runId)) return this.#stoppedBeforeDispatch();
    const adapter = this.#ensureAdapter();
    try {
      await adapter.validateDesktop();
    } catch (error) {
      if (this.#stopped(signal, runId)) return this.#stoppedBeforeDispatch();
      throw error;
    }
    if (this.#stopped(signal, runId)) return this.#stoppedBeforeDispatch();
    let run: ScriptRunResult | undefined;
    try {
      run = await adapter.runScript({
        code: input.code,
        timeoutMs: input.timeoutMs,
        signal,
        createCaptureDirectory: () => this.#captureFiles.createScriptDirectory()
      });
    } catch (error) {
      if (error instanceof ComputerUseError) {
        const stopped = this.#stopped(signal, runId);
        if (stopped && error.code === 'COMPUTER_STOPPED_BEFORE_DISPATCH')
          return this.#stoppedBeforeDispatch();
        // A lost receipt is a terminal task outcome, not a rejected request:
        // both entry points must warn that input may already have occurred.
        if (error.code === 'COMPUTER_ACTION_UNKNOWN')
          return {
            outcome: 'OUTCOME_UNKNOWN',
            runtimeGeneration: this.#runtimeGeneration,
            message: error.message,
            ...(stopped ? { completed: false, stopReason: 'CANCELLED' } : {})
          };
      }
      if (this.#cleanupError !== undefined) throw withCleanupFailure(error, this.#cleanupError);
      throw error;
    }
    if (this.#cleanupError !== undefined) {
      const result = this.#project(run, signal, runId);
      const { script: _script, ...rest } = result;
      return { ...rest, cleanupFailed: true };
    }
    return this.#project(run, signal, runId);
  }

  /**
   * Projects the host report into the published result.
   *
   * `completed` answers one question only: did MAR dispatch this task through
   * without stopping it? A plain script error is `completed: true` because the
   * script ran to its own end and its receipt explains the failure; a stop is
   * `completed: false` plus `stopReason: CANCELLED`, even though the dispatched
   * script's receipt is preserved. `outcome` stays orthogonal: only an
   * unverifiable desktop effect is OUTCOME_UNKNOWN.
   */
  #project(run: ScriptRunResult, signal: AbortSignal, runId: string): ComputerUseResult {
    const { report, images, uncertain } = run;
    const cancelled = this.#stopped(signal, runId);
    return {
      // Only a genuinely unverifiable desktop effect is OUTCOME_UNKNOWN. A
      // script error, a Driver refusal or a limit is a known failure and keeps
      // its own message, so callers can distinguish "did not run" from "may
      // have run".
      outcome: uncertain ? 'OUTCOME_UNKNOWN' : 'SUCCEEDED',
      runtimeGeneration: this.#runtimeGeneration,
      script: report,
      completed: !cancelled,
      ...(cancelled ? { stopReason: 'CANCELLED' as const } : {}),
      ...(images.length === 0 ? {} : { images }),
      ...(report.error === undefined ? {} : { message: report.error.message })
    };
  }

  /** Terminal result for a task that was stopped before any dispatch. */
  #stoppedBeforeDispatch(): ComputerUseResult {
    return {
      outcome: 'SUCCEEDED',
      runtimeGeneration: this.#runtimeGeneration,
      completed: false,
      stopReason: 'CANCELLED'
    };
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closed = true;
    this.#closePromise = (async () => {
      let failure: unknown;
      try {
        if (this.#bindingClose !== undefined) await this.#bindingClose();
        else if (this.#runId !== undefined) await this.detach(this.#runId);
      } catch (error) {
        failure = error;
      }
      try {
        await this.#resetAdapter();
      } catch (error) {
        failure ??= error;
      }
      if (failure !== undefined) throw failure;
      this.#runId = undefined;
      this.#bindingClose = undefined;
      this.#task = undefined;
    })();
    return this.#closePromise;
  }

  #stopped(signal: AbortSignal, runId: string): boolean {
    return signal.aborted || this.#closed || this.#runId !== runId;
  }

  #ensureAdapter(): ComputerAdapter {
    if (this.#adapter !== undefined) return this.#adapter;
    try {
      return (this.#adapter = this.createAdapter(this.runtimeDirectory));
    } catch (error) {
      throw new ComputerUseError(
        'COMPUTER_RUNTIME_UNAVAILABLE',
        'The managed Cua Driver runtime could not be created.',
        { cause: error }
      );
    }
  }

  async #resetAdapter(): Promise<void> {
    const adapter = this.#adapter;
    if (adapter === undefined) return;
    try {
      await adapter.close();
    } catch (error) {
      this.#cleanupError =
        error instanceof ComputerUseError && error.code === 'COMPUTER_CLEANUP_FAILED'
          ? error
          : new ComputerUseError('COMPUTER_CLEANUP_FAILED', 'Cua Driver cleanup failed.', {
              cause: error
            });
      throw this.#cleanupError;
    }
    this.#adapter = undefined;
    this.#runtimeGeneration++;
  }
}

function waitCancelled(): ComputerUseError {
  return new ComputerUseError(
    'COMPUTER_WAIT_CANCELLED',
    'Waiting was cancelled; use wait to inspect the task.'
  );
}

function withCleanupFailure(primary: unknown, cleanup: unknown): Error {
  const message = `${primary instanceof Error ? primary.message : 'Computer Use execution failed.'} Computer Use cleanup failed; further use is blocked.`;
  const cause = new AggregateError([primary, cleanup], 'Computer Use execution and cleanup failed');
  return primary instanceof ComputerUseError
    ? new ComputerUseError(primary.code, message, { cause })
    : new Error(message, { cause });
}
