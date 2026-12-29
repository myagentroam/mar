import { AsyncLocalStorage } from 'node:async_hooks';
import { AgentError } from '../../error.js';

export interface CompactFlight {
  readonly id: string;
  readonly focus: string | undefined;
  readonly speculative?: boolean;
  readonly result: Promise<boolean>;
}

/** One generation and adoption lane, with installation released only by a safe checkpoint. */
export class CompactCoordinator {
  readonly #owner = new AsyncLocalStorage<string>();
  #historyPublication: Promise<unknown> = Promise.resolve();
  #flight:
    | (CompactFlight & {
        ready: Promise<void>;
        release(): void;
        controller: AbortController;
        prepared: boolean;
        settled: boolean;
        waiting: boolean;
        waitAnnounced: boolean;
      })
    | undefined;

  get pending(): boolean {
    return this.#flight !== undefined;
  }
  /** A prepared or settled flight can be drained without waiting for generation. */
  get checkpointReady(): boolean {
    const flight = this.#flight;
    return flight !== undefined && (flight.prepared || flight.settled);
  }
  get waiting(): boolean {
    return this.#flight?.waiting === true;
  }
  get waitAnnounced(): boolean {
    return this.#flight?.waitAnnounced === true;
  }

  get speculative(): boolean {
    return this.#flight?.speculative === true;
  }

  get unfinishedSpeculationId(): string | undefined {
    const flight = this.#flight;
    return flight?.speculative && !flight.settled ? flight.id : undefined;
  }

  /** Order Compact receipts and diagnostics against GC, without locking generation or input appends. */
  async publishHistory<T>(action: () => Promise<T>): Promise<T> {
    const pending = this.#historyPublication.catch(() => undefined).then(action);
    this.#historyPublication = pending;
    try {
      return await pending;
    } finally {
      if (this.#historyPublication === pending) this.#historyPublication = Promise.resolve();
    }
  }

  assertNotReentrant(): void {
    if (this.#owner.getStore())
      throw new AgentError('MAR_AGENT_COMPACT_REENTRANT', 'Recursive compaction is not allowed.');
  }

  start(
    id: string,
    focus: string | undefined,
    run: (prepare: () => Promise<void>, signal: AbortSignal) => Promise<boolean>,
    speculative = false
  ): CompactFlight {
    this.assertNotReentrant();
    const previous = this.#flight;
    if (previous && !(previous.speculative && !speculative)) {
      if (focus !== undefined && focus !== previous.focus)
        throw new AgentError(
          'MAR_AGENT_COMPACT_CONFLICT',
          'A different compaction is already active.'
        );
      return previous;
    }
    previous?.controller.abort(
      new AgentError('MAR_AGENT_CANCELLED', 'Background summary superseded.')
    );
    let ready!: () => void;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    const flight = {
      id,
      focus,
      speculative,
      controller,
      prepared: false,
      settled: false,
      waiting: false,
      waitAnnounced: false,
      release,
      ready: new Promise<void>((resolve) => {
        ready = resolve;
      }),
      result: undefined as unknown as Promise<boolean>
    };
    this.#flight = flight;
    const abort = () => release();
    controller.signal.addEventListener('abort', abort, { once: true });
    flight.result = this.#owner.run(id, async () => {
      try {
        // Explicit Compact replaces speculation, but never overlaps its generation or cleanup.
        if (previous) await previous.result.catch(() => undefined);
        controller.signal.throwIfAborted();
        return await run(async () => {
          controller.signal.throwIfAborted();
          flight.prepared = true;
          ready();
          await gate;
          controller.signal.throwIfAborted();
        }, controller.signal);
      } finally {
        flight.settled = true;
        ready();
        controller.signal.removeEventListener('abort', abort);
        // A replacement already owns this storage while it waits for speculation to drain.
        if (this.#flight === flight) this.#owner.disable();
      }
    });
    // The result remains observable at the next checkpoint, including asynchronous failures.
    void flight.result.catch(() => undefined);
    return flight;
  }

  async checkpoint(
    wait: boolean,
    beforeRelease?: () => Promise<void>
  ): Promise<boolean | undefined> {
    const flight = this.#flight;
    if (!flight || (!wait && !this.checkpointReady)) return undefined;
    flight.waiting ||= wait;
    // Make the wait visible to generation immediately, but keep the gate closed until publication.
    if (beforeRelease) {
      flight.waitAnnounced = true;
      await beforeRelease();
    }
    try {
      await flight.ready;
      flight.release();
      return await flight.result;
    } finally {
      if (this.#flight === flight) this.#flight = undefined;
    }
  }

  async close(reason: unknown): Promise<void> {
    const flight = this.#flight;
    if (!flight) return;
    flight.controller.abort(reason);
    await this.checkpoint(true).catch(() => undefined);
  }
}
