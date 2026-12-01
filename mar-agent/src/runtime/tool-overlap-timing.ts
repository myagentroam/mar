import type { ClientToolCall } from './tool-round-contract.js';

interface CallTiming {
  kind: 'exec' | 'other';
  readyAtMs?: number;
  serial?: boolean;
  workAtMs?: number;
  handlerAtMs?: number;
  eligible?: boolean;
  resultAtMs?: number;
}

/** Opt-in, execution-local observations. Never retain model or tool payloads in the exported trace. */
export class ToolOverlapTiming {
  readonly #origin = performance.now();
  readonly #rounds: ToolOverlapRoundTiming[] = [];
  #current: ToolOverlapRoundTiming | undefined;
  #droppedRounds = 0;

  beginRound(): { round: ToolOverlapRoundTiming; requestDispatched: () => void } {
    const previous = this.#current;
    if (previous?.touched) {
      if (this.#rounds.length < 256) this.#rounds.push(previous);
      else this.#droppedRounds++;
    }
    const round = new ToolOverlapRoundTiming(() => performance.now() - this.#origin);
    this.#current = round;
    return { round, requestDispatched: () => previous?.requestDispatched() };
  }

  snapshot() {
    const current = this.#current?.touched ? this.#current : undefined;
    const includeCurrent = current !== undefined && this.#rounds.length < 256;
    return {
      droppedRounds: this.#droppedRounds + (current && !includeCurrent ? 1 : 0),
      rounds: (includeCurrent ? [...this.#rounds, current] : this.#rounds).map((round) =>
        round.snapshot()
      )
    };
  }
}

/** Track the existing batch path, including deferred work and its barrier positions. */
export class ToolOverlapRoundTiming {
  readonly #calls: CallTiming[] = [];
  readonly #byCall = new WeakMap<ClientToolCall, CallTiming>();
  #overflow = false;
  #streamExitAtMs: number | undefined;
  #afterModelAtMs: number | undefined;
  #batchResultAtMs: number | undefined;
  #nextRequestAtMs: number | undefined;
  #normalStreamExit = false;

  constructor(private readonly now: () => number) {}

  get touched(): boolean {
    return this.#calls.length !== 0;
  }

  ready(call: ClientToolCall): void {
    if (this.#calls.length >= 128) {
      this.#overflow = true;
      return;
    }
    const timing: CallTiming = {
      kind: call.name === 'exec' ? 'exec' : 'other',
      ...(call.argumentError === undefined ? { readyAtMs: this.now() } : {})
    };
    this.#calls.push(timing);
    this.#byCall.set(call, timing);
  }

  streamExit(normal: boolean): void {
    this.#streamExitAtMs ??= this.now();
    this.#normalStreamExit = normal;
  }

  afterModel(): void {
    this.#afterModelAtMs = this.now();
  }

  workStarted(call: ClientToolCall, serial: boolean): void {
    const timing = this.#byCall.get(call);
    if (timing) {
      timing.serial = serial;
      timing.workAtMs = this.now();
    }
  }

  handlerStarted(call: ClientToolCall, eligible: boolean): void {
    const timing = this.#byCall.get(call);
    if (!timing) return;
    // A Hook can call next more than once. Such invocations are not pilot candidates.
    timing.eligible = timing.handlerAtMs === undefined && eligible;
    timing.handlerAtMs ??= this.now();
  }

  resultReady(call: ClientToolCall, failed: boolean): void {
    const timing = this.#byCall.get(call);
    if (!timing) return;
    if (failed) timing.eligible = false;
    timing.resultAtMs = this.now();
  }

  batchReady(): void {
    this.#batchResultAtMs = this.now();
  }

  requestDispatched(): void {
    this.#nextRequestAtMs ??= this.now();
  }

  snapshot() {
    return {
      normalStreamExit: this.#normalStreamExit,
      overflow: this.#overflow,
      streamExitAtMs: this.#streamExitAtMs,
      afterModelAtMs: this.#afterModelAtMs,
      batchResultAtMs: this.#batchResultAtMs,
      nextRequestAtMs: this.#nextRequestAtMs,
      calls: this.#calls
    };
  }
}
