import {
  ComputerUseError,
  type ComputerUseInput,
  type ComputerUseTaskResult,
  type ComputerUseWaitInput
} from './contracts.js';
import {
  ComputerUseDesktopLeaseService,
  ComputerUseSessionResources,
  type ComputerAdapter
} from './session.js';

export interface ComputerUseBinding {
  call(input: ComputerUseInput, signal: AbortSignal): Promise<ComputerUseTaskResult>;
  wait(input: ComputerUseWaitInput, signal: AbortSignal): Promise<ComputerUseTaskResult>;
  close(): Promise<void>;
}

export interface ComputerUseProviderOptions {
  readonly lease?: ComputerUseDesktopLeaseService;
  readonly createAdapter: () => ComputerAdapter | Promise<ComputerAdapter>;
}

/**
 * Owns binding admission, the shared desktop lease and Session resource lifetimes
 * for one Node. Admission uses the configured switch, never desktop readiness.
 * The Session owns tasks and prepares its adapter only once a task starts.
 */
export class ComputerUseProvider {
  readonly #lease: ComputerUseDesktopLeaseService;
  readonly #sessions = new Map<string, ComputerUseSessionResources>();
  #disposed = false;
  #resetPromise: Promise<void> | undefined;
  #resetFailure: Error | undefined;

  constructor(
    private readonly enabled: () => boolean,
    private readonly options: ComputerUseProviderOptions
  ) {
    this.#lease = options.lease ?? new ComputerUseDesktopLeaseService();
  }

  async bind(input: {
    readonly runId: string;
    readonly sessionId: string;
    readonly mode: 'run' | 'plan' | 'compact';
    readonly enabled: boolean;
    readonly modelSupportsImages: boolean;
    readonly signal?: AbortSignal;
  }): Promise<ComputerUseBinding | undefined> {
    // A Run without desktop access does not participate in desktop cleanup.
    if (!this.enabled() || !input.enabled || input.mode !== 'run' || !input.modelSupportsImages)
      return undefined;
    if (this.#disposed || this.#resetPromise !== undefined || this.#resetFailure !== undefined)
      throw new ComputerUseError('COMPUTER_UNAVAILABLE', 'Computer Use provider is closed.');
    const session =
      this.#sessions.get(input.sessionId) ??
      new ComputerUseSessionResources(this.#lease, this.options.createAdapter);
    session.attach(input.runId, input.signal);
    this.#sessions.set(input.sessionId, session);
    let closed = false;
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      if (closing !== undefined) return closing;
      closed = true;
      closing = session.detach(input.runId);
      return closing;
    };
    session.setBindingClose(close);
    return {
      call: (executionInput, signal) => {
        if (closed || this.#sessions.get(input.sessionId) !== session)
          return Promise.reject(
            new ComputerUseError('COMPUTER_UNAVAILABLE', 'Computer Use binding is closed.')
          );
        return session.call(executionInput, signal);
      },
      wait: (waitInput, signal) => {
        if (closed || this.#sessions.get(input.sessionId) !== session)
          return Promise.reject(
            new ComputerUseError('COMPUTER_UNAVAILABLE', 'Computer Use binding is closed.')
          );
        return session.wait(waitInput, signal);
      },
      close
    };
  }

  async releaseSession(sessionId: string): Promise<void> {
    const session = this.#sessions.get(sessionId);
    if (session !== undefined) await this.#destroySession(sessionId, session);
  }

  reset(): Promise<void> {
    if (this.#resetPromise !== undefined) return this.#resetPromise;
    if (this.#resetFailure !== undefined) return Promise.reject(this.#resetFailure);
    const reset = (async () => {
      const results = await Promise.allSettled(
        [...this.#sessions.entries()].map(([sessionId, entry]) =>
          this.#destroySession(sessionId, entry)
        )
      );
      const failures = results.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected'
      );
      if (failures.length > 0)
        throw new ComputerUseError('COMPUTER_CLEANUP_FAILED', 'Computer Use cleanup failed.', {
          cause: new AggregateError(failures.map((failure) => failure.reason))
        });
    })();
    this.#resetPromise = reset;
    void reset.then(
      () => {
        this.#resetPromise = undefined;
      },
      (error: unknown) => {
        this.#resetFailure =
          error instanceof Error
            ? error
            : new Error('Computer Use cleanup failed.', { cause: error });
        this.#resetPromise = undefined;
      }
    );
    return reset;
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.reset();
  }

  async #destroySession(sessionId: string, session: ComputerUseSessionResources): Promise<void> {
    await session.close();
    if (this.#sessions.get(sessionId) === session) this.#sessions.delete(sessionId);
  }
}
