import {
  canUseDesktop,
  ComputerUseError,
  type ComputerSupport,
  type ComputerUseConfiguration,
  type ComputerUseInput,
  type ComputerUseTaskResult,
  type ComputerUseWaitInput
} from './contracts.js';
import { CuaDriverAdapter, platformName } from './cua-adapter.js';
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
  readonly probe?: (configuration: ComputerUseConfiguration) => Promise<ComputerSupport>;
  readonly createAdapter?: (runtimeDirectory: string) => ComputerAdapter;
}

/**
 * Owns binding admission, the shared desktop lease and Session resource
 * lifetimes for one Node. Both MCP and CLI bind here; the adapter owns probes
 * and native handles, and the Session owns tasks.
 */
export class ComputerUseProvider {
  readonly #lease: ComputerUseDesktopLeaseService;
  readonly #probe: (configuration: ComputerUseConfiguration) => Promise<ComputerSupport>;
  readonly #createAdapter: (runtimeDirectory: string) => ComputerAdapter;
  readonly #sessions = new Map<
    string,
    {
      readonly runtimeDirectory: string;
      readonly session: ComputerUseSessionResources;
    }
  >();
  readonly #pendingBinds = new Map<string, Set<{ released: boolean }>>();
  #supportKey: string | undefined;
  #supportPromise: Promise<ComputerSupport> | undefined;
  #disposed = false;
  #resetPromise: Promise<void> | undefined;
  #resetFailure: Error | undefined;

  constructor(
    private readonly configuration:
      ComputerUseConfiguration | (() => ComputerUseConfiguration | undefined),
    options: ComputerUseProviderOptions = {}
  ) {
    this.#lease = options.lease ?? new ComputerUseDesktopLeaseService();
    this.#probe =
      options.probe ??
      ((configuration) =>
        // A support check is not a Session: it must release the embedded Driver it
        // starts instead of leaving an FFI handle per probe.
        CuaDriverAdapter.probeSupport(configuration.runtimeDirectory));
    this.#createAdapter =
      options.createAdapter ?? ((runtimeDirectory) => new CuaDriverAdapter({ runtimeDirectory }));
  }

  support(): Promise<ComputerSupport> {
    const configuration = this.#configuration();
    // Disabled means "no Computer Use", not "probe an empty path": that would
    // import the Driver from the working directory just to say no.
    if (configuration === undefined || !configuration.enabled)
      return Promise.resolve({
        available: false,
        reasonCode: 'COMPUTER_USE_DISABLED',
        platform: platformName(),
        backend: 'CUA',
        runtimeVersion: configuration?.runtimeVersion ?? '',
        supportsScreenshot: false,
        supportsInput: false,
        supportsPrimaryDisplay: false
      });
    return this.#support(configuration);
  }

  async bind(input: {
    readonly runId: string;
    readonly sessionId: string;
    readonly mode: 'run' | 'plan' | 'compact';
    readonly enabled: boolean;
    readonly modelSupportsImages: boolean;
    readonly signal?: AbortSignal;
  }): Promise<ComputerUseBinding | undefined> {
    if (this.#disposed || this.#resetPromise !== undefined || this.#resetFailure !== undefined)
      throw new ComputerUseError('COMPUTER_UNAVAILABLE', 'Computer Use provider is closed.');
    const token = { released: false };
    const pending = this.#pendingBinds.get(input.sessionId) ?? new Set();
    pending.add(token);
    this.#pendingBinds.set(input.sessionId, pending);
    try {
      const configuration = this.#configuration();
      if (
        configuration?.enabled !== true ||
        !input.enabled ||
        input.mode !== 'run' ||
        !input.modelSupportsImages
      )
        return undefined;
      const support = await this.#support(configuration);
      if (!canUseDesktop(support)) return undefined;
      this.#assertBindingAvailable(token);
      let retained = this.#sessions.get(input.sessionId);
      if (retained !== undefined && retained.runtimeDirectory !== configuration.runtimeDirectory) {
        await this.#destroySession(input.sessionId, retained);
        this.#assertBindingAvailable(token);
        retained = undefined;
      }
      const entry = retained ?? {
        runtimeDirectory: configuration.runtimeDirectory,
        session: new ComputerUseSessionResources(
          configuration.runtimeDirectory,
          this.#lease,
          async () => {
            const current = await this.#probe(configuration);
            if (!canUseDesktop(current))
              throw new ComputerUseError(
                current.reasonCode ?? 'COMPUTER_UNAVAILABLE',
                'The interactive desktop is no longer available.'
              );
          },
          (runtimeDirectory) => this.#createAdapter(runtimeDirectory)
        )
      };
      if (retained === undefined) this.#sessions.set(input.sessionId, entry);
      entry.session.attach(input.runId, input.signal);
      let closed = false;
      let closing: Promise<void> | undefined;
      const close = (): Promise<void> => {
        if (closing !== undefined) return closing;
        closed = true;
        closing = entry.session.detach(input.runId);
        return closing;
      };
      entry.session.setBindingClose(close);
      return {
        call: (executionInput, signal) => {
          if (closed || this.#sessions.get(input.sessionId) !== entry)
            return Promise.reject(
              new ComputerUseError('COMPUTER_UNAVAILABLE', 'Computer Use binding is closed.')
            );
          return entry.session.call(executionInput, signal);
        },
        wait: (waitInput, signal) => {
          if (closed || this.#sessions.get(input.sessionId) !== entry)
            return Promise.reject(
              new ComputerUseError('COMPUTER_UNAVAILABLE', 'Computer Use binding is closed.')
            );
          return entry.session.wait(waitInput, signal);
        },
        close
      };
    } finally {
      pending.delete(token);
      if (pending.size === 0) this.#pendingBinds.delete(input.sessionId);
    }
  }

  async releaseSession(sessionId: string): Promise<void> {
    for (const token of this.#pendingBinds.get(sessionId) ?? []) token.released = true;
    const entry = this.#sessions.get(sessionId);
    if (entry !== undefined) await this.#destroySession(sessionId, entry);
  }

  reset(): Promise<void> {
    if (this.#resetPromise !== undefined) return this.#resetPromise;
    if (this.#resetFailure !== undefined) return Promise.reject(this.#resetFailure);
    this.#supportKey = undefined;
    this.#supportPromise = undefined;
    for (const pending of this.#pendingBinds.values())
      for (const token of pending) token.released = true;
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

  #configuration(): ComputerUseConfiguration | undefined {
    return typeof this.configuration === 'function' ? this.configuration() : this.configuration;
  }

  #assertBindingAvailable(token: { released: boolean }): void {
    if (!this.#disposed && !token.released) return;
    throw new ComputerUseError(
      'COMPUTER_UNAVAILABLE',
      'Computer Use Session resources were released while binding.'
    );
  }

  #support(configuration: ComputerUseConfiguration): Promise<ComputerSupport> {
    const key = `${configuration.enabled}:${configuration.runtimeDirectory}:${configuration.runtimeVersion}`;
    if (this.#supportKey !== key) {
      this.#supportKey = key;
      this.#supportPromise = this.#probe(configuration);
    }
    return this.#supportPromise!;
  }

  async #destroySession(
    sessionId: string,
    entry: {
      readonly session: ComputerUseSessionResources;
    }
  ): Promise<void> {
    if (this.#sessions.get(sessionId) !== entry) return;
    await entry.session.close();
    if (this.#sessions.get(sessionId) === entry) this.#sessions.delete(sessionId);
  }
}
