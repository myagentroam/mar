import { PeerPacer } from './node-stream-pacer.js';
import { StreamBudget } from './node-stream-flow.js';
import { NodeStream } from './node-stream.js';
import {
  decodeNodeStreamFrame,
  encodeNodeStreamFrame,
  type NodeStreamFrame
} from './node-stream-wire.js';

export type NodeStreamOpen = Pick<Extract<NodeStreamFrame, { type: 'OPEN' }>, 'kind' | 'grant'>;
export type NodeStreamHandler = (stream: NodeStream, signal: AbortSignal) => Promise<void>;
type Entry = {
  stream: NodeStream;
  pending?: PromiseWithResolvers<NodeStream | undefined>;
  opening?: Promise<void>;
  scope: AbortController;
  accepting?: boolean;
};

type Options = {
  /** Carriers with synchronous peer delivery must signal submission before reentrant receive. */
  send(bytes: Uint8Array<ArrayBuffer>, signal?: AbortSignal, submitted?: () => void): Promise<void>;
  maxStreams: number;
  onOpenTimeout?: () => void;
  adaptive?: boolean | 'relay';
  /** Authorize only. The returned handler starts after the stream is accepted. */
  accept?(request: NodeStreamOpen, signal: AbortSignal): Promise<NodeStreamHandler | undefined>;
};

/** Owns the substreams on one admitted carrier; the path adapter owns the carrier itself. */
export class NodeStreamMux {
  readonly #entries = new Map<number, Entry>();
  readonly #pacer = new PeerPacer();
  readonly #outgoing = new StreamBudget();
  readonly #incoming = new StreamBudget();
  #lastStreamId = 0;
  #failure?: Error;

  constructor(private readonly options: Options) {}

  get closed(): boolean {
    return this.#failure !== undefined;
  }

  async openStream(request: NodeStreamOpen, signal?: AbortSignal): Promise<NodeStream | undefined> {
    signal?.throwIfAborted();
    if (this.#failure !== undefined) return undefined;
    if (this.options.accept !== undefined) throw new Error('NODE_STREAM_DIRECTION_INVALID');
    if (this.#lastStreamId === 0xffffffff || this.#entries.size >= this.options.maxStreams)
      throw new Error('NODE_STREAM_LIMIT');

    const id = ++this.#lastStreamId;
    const entry = this.#create(id);
    const opened = (entry.pending = Promise.withResolvers<NodeStream | undefined>());
    const abort = () => entry.stream.close();
    signal?.addEventListener('abort', abort, { once: true });
    // A carrier may confirm handoff inline or after draining. Until then the
    // send result decides whether cancellation needs a RESET at all.
    let submitted = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const markSubmitted = () => {
      if (submitted) return;
      // Backpressure is local. Start the peer response deadline only at carrier handoff.
      const timeout = this.options.onOpenTimeout;
      if (timeout && entry.pending && !entry.scope.signal.aborted)
        deadline = setTimeout(() => {
          // Only this unanswered OPEN can select Relay. Disconnect fails every other stream.
          opened.resolve(undefined);
          timeout();
        }, 3000);
      submitted = true;
      delete entry.opening;
    };
    const opening = this.#send(
      { type: 'OPEN', streamId: id, kind: request.kind, grant: request.grant },
      entry.scope.signal,
      markSubmitted
    );
    if (!submitted) entry.opening = opening;
    void opening.then(markSubmitted, () =>
      entry.stream.fail(new Error('NODE_STREAM_DISCONNECTED'))
    );
    try {
      return await opened.promise;
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', abort);
    }
  }

  receive(input: unknown): void {
    if (this.#failure !== undefined) return;
    const frame = decodeNodeStreamFrame(input);
    if (frame.type === 'OPEN') {
      const accept = this.options.accept;
      if (accept === undefined || frame.streamId <= this.#lastStreamId)
        throw new Error('NODE_STREAM_OPEN_INVALID');
      this.#lastStreamId = frame.streamId;
      if (this.#entries.size >= this.options.maxStreams) {
        void this.#send({
          type: 'RESET',
          streamId: frame.streamId,
          code: 'NODE_STREAM_LIMIT'
        }).catch(() => {});
      } else {
        const entry = this.#create(frame.streamId);
        void this.#accept(frame, entry, entry.scope.signal, accept);
      }
      return;
    }

    if (frame.streamId > this.#lastStreamId) throw new Error('NODE_STREAM_ID_INVALID');
    const entry = this.#entries.get(frame.streamId);
    if (entry === undefined) return; // A reset can cross frames already in flight.
    if (frame.type === 'OPENED' && entry.pending !== undefined) {
      if (frame.adaptive || frame.relayWindow) {
        if (
          (frame.adaptive && this.options.adaptive !== true) ||
          (frame.relayWindow && this.options.adaptive !== 'relay')
        )
          return entry.stream.reset('NODE_STREAM_STATE_INVALID');
        entry.stream.enableAdaptiveWindow(this.#outgoing, this.#incoming, frame.relayWindow);
      }
      entry.pending.resolve(entry.stream);
      delete entry.pending;
      delete entry.opening;
    } else if (frame.type === 'RESET') {
      entry.stream.receive(frame);
    } else if (frame.type === 'OPENED' || entry.pending !== undefined || entry.accepting) {
      entry.stream.reset('NODE_STREAM_STATE_INVALID');
    } else {
      entry.stream.receive(frame);
    }
  }

  disconnect(): void {
    if (this.#failure !== undefined) return;
    this.#failure = new Error('NODE_STREAM_DISCONNECTED');
    for (const { stream } of this.#entries.values()) stream.fail(this.#failure);
  }

  #create(id: number): Entry {
    const scope = new AbortController();
    const entry: Entry = {
      scope,
      stream: new NodeStream(
        id,
        (frame, signal = scope.signal, submitted) => {
          if (frame.type !== 'RESET') return this.#send(frame, signal, submitted);
          return entry.opening ? entry.opening.then(() => this.#send(frame)) : this.#send(frame);
        },
        (error) => {
          this.#entries.delete(id);
          if (error !== undefined) {
            entry.pending?.reject(error);
            scope.abort(error);
          }
        },
        this.#pacer
      )
    };
    this.#entries.set(id, entry);
    return entry;
  }

  async #send(frame: NodeStreamFrame, signal?: AbortSignal, submitted?: () => void): Promise<void> {
    if (this.#failure !== undefined) throw this.#failure;
    await this.options.send(encodeNodeStreamFrame(frame), signal, submitted);
  }

  async #accept(
    frame: Extract<NodeStreamFrame, { type: 'OPEN' }>,
    entry: Entry,
    signal: AbortSignal,
    accept: NonNullable<Options['accept']>
  ) {
    if (frame.relayWindow && this.options.adaptive !== 'relay')
      return entry.stream.reset('NODE_STREAM_STATE_INVALID');
    entry.accepting = true;
    try {
      const handler = await accept({ kind: frame.kind, grant: frame.grant }, signal);
      if (signal.aborted) return;
      if (handler === undefined) {
        entry.stream.reset('RESOURCE_DENIED');
        return;
      }
      entry.accepting = false;
      const direct = this.options.adaptive === true;
      if (direct || frame.relayWindow)
        entry.stream.enableAdaptiveWindow(this.#outgoing, this.#incoming, frame.relayWindow);
      await this.#send(
        {
          type: 'OPENED',
          streamId: frame.streamId,
          ...(direct ? { adaptive: true as const } : {}),
          ...(frame.relayWindow ? { relayWindow: frame.relayWindow } : {})
        },
        signal
      );
      if (!signal.aborted) await handler(entry.stream, signal);
    } catch {
      if (!signal.aborted) entry.stream.reset('NODE_STREAM_HANDLER_FAILED');
    }
  }
}
