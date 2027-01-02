import { describe, expect, it, vi } from 'vitest';
import { openNodeRelayPath } from '../../src/node-relay-path.js';
import { NodeStream } from '../../src/node-stream.js';
import { StreamBudget, StreamCredit } from '../../src/node-stream-flow.js';
import { NodeStreamMux } from '../../src/node-stream-mux.js';
import { bindNodeDirectPath, rtcNodeStreamCarrier } from '../../src/node-stream-path.js';
import {
  decodeNodeStreamFrame,
  encodeNodeRelayHandshake,
  encodeNodeStreamFrame,
  NODE_RELAY_WINDOW_BYTES,
  NODE_STREAM_WINDOW_BYTES as base,
  type NodeStreamFrame
} from '../../src/node-stream-wire.js';

async function open(offer: boolean | 'relay' = true, confirm: boolean | 'relay' = true) {
  const frames: NodeStreamFrame[] = [];
  const mux = new NodeStreamMux({
    maxStreams: 4,
    adaptive: offer,
    async send(bytes) {
      frames.push(decodeNodeStreamFrame(bytes));
    }
  });
  const receive = (frame: NodeStreamFrame) => mux.receive(encodeNodeStreamFrame(frame));
  const pending = mux.openStream({ kind: 'file', grant: 'ticket' });
  receive({
    type: 'OPENED',
    streamId: 1,
    ...(confirm === 'relay'
      ? { relayWindow: NODE_RELAY_WINDOW_BYTES }
      : confirm
        ? { adaptive: true as const }
        : {})
  });
  return { frames, receive, stream: (await pending)!, mux };
}

describe('Stream consumption feedback', () => {
  it('paces sustained data across streams without delaying interactive writes or leaking waits', async () => {
    vi.useFakeTimers();
    try {
      const frames: NodeStreamFrame[] = [];
      const mux = new NodeStreamMux({
        maxStreams: 4,
        adaptive: true,
        async send(bytes) {
          frames.push(decodeNodeStreamFrame(bytes));
        }
      });
      const receive = (frame: NodeStreamFrame) => mux.receive(encodeNodeStreamFrame(frame));
      const connect = async (streamId: number, kind = 'file-download') => {
        const opened = mux.openStream({ kind, grant: 'ticket' });
        receive({ type: 'OPENED', streamId, adaptive: true });
        return (await opened)!;
      };
      const a = await connect(1),
        b = await connect(2),
        terminal = await connect(3, 'terminal');
      const write = a.write(new Uint8Array(base * 4));
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 8; i++) {
        await vi.advanceTimersByTimeAsync(50);
        receive({ type: 'WINDOW', streamId: 1, bytes: 32768 });
      }
      frames.length = 0;
      const second = b.write(new Uint8Array(base));
      await vi.advanceTimersByTimeAsync(1);
      await terminal.write(Uint8Array.of(1));
      expect(frames.at(-1)).toMatchObject({ type: 'DATA', streamId: 3 });
      expect(frames.filter((f) => f.type === 'DATA' && f.streamId === 2).length).toBeLessThan(2);
      receive({ type: 'FIN', streamId: 1 });
      b.close();
      await expect(second).rejects.toThrow('NODE_STREAM_CANCELLED');
      const count = frames.length;
      await vi.advanceTimersByTimeAsync(500);
      expect(
        frames
          .slice(count)
          .some((f) => f.type === 'DATA' && f.streamId === 1 && f.bytes.length < 32768)
      ).toBe(true);
      expect(frames.slice(count).some((f) => f.streamId === 2)).toBe(false);
      mux.disconnect();
      await expect(write).rejects.toThrow('NODE_STREAM_DISCONNECTED');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases a pending Relay write on remote reset without a late DATA frame', async () => {
    vi.useFakeTimers();
    try {
      const { stream, receive, frames } = await open('relay', 'relay');
      const write = stream.write(new Uint8Array(base * 4));
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(50);
        receive({ type: 'WINDOW', streamId: 1, bytes: 32768 });
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(1);
      receive({ type: 'RESET', streamId: 1, code: 'NODE_STREAM_CANCELLED' });
      await expect(write).rejects.toThrow('NODE_STREAM_CANCELLED');
      expect(vi.getTimerCount()).toBe(0);
      const count = frames.length;
      await vi.runAllTimersAsync();
      expect(frames).toHaveLength(count);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps clocks local to a peer and forgets the old pace after its last stream resets', async () => {
    vi.useFakeTimers();
    try {
      const { mux, stream, receive, frames } = await open();
      const pending = stream.write(new Uint8Array(base * 4));
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(50);
        receive({ type: 'WINDOW', streamId: 1, bytes: 32768 });
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(1);
      const other = await open();
      await other.stream.write(new Uint8Array(32768));
      expect(other.frames.at(-1)).toMatchObject({ type: 'DATA', bytes: { length: 32768 } });
      other.mux.disconnect();
      stream.close();
      await expect(pending).rejects.toThrow('NODE_STREAM_CANCELLED');
      const next = mux.openStream({ kind: 'file-upload', grant: 'fresh' });
      receive({ type: 'OPENED', streamId: 2, adaptive: true });
      await (await next)!.write(new Uint8Array(32768));
      expect(frames.at(-1)).toMatchObject({ type: 'DATA', streamId: 2, bytes: { length: 32768 } });
      mux.disconnect();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not pace a fresh transfer from idle traffic beside an unread sibling', async () => {
    vi.useFakeTimers();
    try {
      const { mux, stream, receive, frames } = await open();
      await stream.write(new Uint8Array(base));
      const pending = mux.openStream({ kind: 'terminal', grant: 'term' });
      receive({ type: 'OPENED', streamId: 2, adaptive: true });
      const terminal = (await pending)!;
      for (let i = 0; i < 65; i++) {
        await terminal.write(Uint8Array.of(1));
        await vi.advanceTimersByTimeAsync(100);
        receive({ type: 'WINDOW', streamId: 2, bytes: 1024 });
      }
      const fresh = mux.openStream({ kind: 'file-upload', grant: 'fresh' });
      receive({ type: 'OPENED', streamId: 3, adaptive: true });
      const transfer = (await fresh)!.write(new Uint8Array(32768));
      await vi.advanceTimersByTimeAsync(0);
      const first = frames.at(-1);
      await vi.runAllTimersAsync();
      await transfer;
      mux.disconnect();
      expect(first).toMatchObject({ type: 'DATA', streamId: 3, bytes: { length: 32768 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([4, 9])('forgets a stalled sibling after %i feedback intervals', async (intervals) => {
    vi.useFakeTimers();
    try {
      const { mux, stream, receive, frames } = await open();
      await stream.write(new Uint8Array(base));
      receive({ type: 'WINDOW', streamId: 1, bytes: 32768 });
      const pending = mux.openStream({ kind: 'file-upload', grant: 'upload' });
      receive({ type: 'OPENED', streamId: 2, adaptive: true });
      const upload = (await pending)!;
      const sending = upload.write(new Uint8Array(base * 4));
      for (let i = 0; i < intervals; i++) {
        await vi.advanceTimersByTimeAsync(50);
        receive({ type: 'WINDOW', streamId: 2, bytes: 32768 });
      }
      upload.close();
      await expect(sending).rejects.toThrow('NODE_STREAM_CANCELLED');
      const next = stream.write(new Uint8Array(32768));
      await vi.runAllTimersAsync();
      await next;
      const last = frames.at(-1);
      mux.disconnect();
      expect(last?.type === 'DATA' && last.bytes.length).toBe(32768);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns only consumed credit in batches, including a timed tail, and cancels on reset', async () => {
    vi.useFakeTimers();
    try {
      const { stream, receive, frames } = await open(false, false);
      const reader = stream[Symbol.asyncIterator]();
      const push = () => receive({ type: 'DATA', streamId: 1, bytes: new Uint8Array(32768) });
      for (let i = 0; i < 6; i++) push();
      await reader.next();
      await vi.advanceTimersByTimeAsync(20);
      const feedback = () => frames.filter((f) => f.type === 'WINDOW').map((f) => f.bytes);
      expect(feedback()).toEqual([]);
      for (let i = 0; i < 4; i++) await reader.next();
      expect(feedback()).toEqual([131072]);
      await reader.next();
      await vi.advanceTimersByTimeAsync(20);
      expect(feedback()).toEqual([131072, 32768]);
      push();
      await reader.next();
      stream.close();
      await vi.runAllTimersAsync();
      expect(feedback()).toEqual([131072, 32768]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [true, false],
    [true, true],
    ['relay', false],
    ['relay', 'relay']
  ] as const)(
    'only grows after a matching offer %s and confirmation %s',
    async (offer, confirm) => {
      vi.useFakeTimers();
      try {
        const { stream, frames, receive } = await open(offer, confirm);
        const sending = stream.write(new Uint8Array(base * 5));
        const sent = () =>
          frames.filter((f) => f.type === 'DATA').reduce((n, f) => n + f.bytes.length, 0);
        await vi.advanceTimersByTimeAsync(10);
        expect(sent()).toBe(base);
        for (let i = 0; i < 2; i++) {
          receive({ type: 'WINDOW', streamId: 1, bytes: base });
          await vi.advanceTimersByTimeAsync(10);
        }
        if (confirm) expect(sent()).toBeGreaterThan(base * 3);
        else expect(sent()).toBe(base * 3);
        stream.close();
        await expect(sending).rejects.toThrow('NODE_STREAM_CANCELLED');
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('does not inflate the flight indefinitely at a constant consumption rate', async () => {
    vi.useFakeTimers();
    try {
      const { stream, frames, receive } = await open();
      const sending = stream.write(new Uint8Array(base * 48));
      for (let i = 0; i < 64; i++) {
        await vi.advanceTimersByTimeAsync(2);
        receive({ type: 'WINDOW', streamId: 1, bytes: base / 2 });
      }
      await vi.advanceTimersByTimeAsync(0);
      const sent = frames
        .filter((f) => f.type === 'DATA')
        .reduce((total, f) => total + f.bytes.length, 0);
      expect(sent - base * 32).toBeLessThanOrEqual(2 * base);
      stream.close();
      await expect(sending).rejects.toThrow('NODE_STREAM_CANCELLED');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects unoffered or malformed adaptive confirmations', async () => {
    await expect(open(false, true)).rejects.toThrow('NODE_STREAM_STATE_INVALID');
    await expect(open('relay', true)).rejects.toThrow('NODE_STREAM_STATE_INVALID');
    await expect(open(true, 'relay')).rejects.toThrow('NODE_STREAM_STATE_INVALID');
    const bad = { type: 'OPENED', streamId: 1, adaptive: 1 };
    expect(() => encodeNodeStreamFrame(bad as unknown as NodeStreamFrame)).toThrow();
  });

  it('shrinks a busy stream when consumption stalls without revoking outstanding bytes', async () => {
    vi.useFakeTimers();
    try {
      const { stream, frames, receive } = await open();
      const sending = stream.write(new Uint8Array(base * 32));
      let returned = 0;
      const outstanding = () =>
        frames.filter((f) => f.type === 'DATA').reduce((n, f) => n + f.bytes.length, 0) - returned;
      const consume = async (delay: number) => {
        await vi.advanceTimersByTimeAsync(delay);
        receive({ type: 'WINDOW', streamId: 1, bytes: base / 2 });
        returned += base / 2;
        await vi.advanceTimersByTimeAsync(0);
      };
      for (let i = 0; i < 10; i++) await consume(5);
      const fast = outstanding();
      expect(fast).toBeGreaterThan(base);
      for (let i = 0; i < 18; i++) await consume(100);
      expect(outstanding()).toBeLessThan(fast);
      // No further credit arrives. Let already authorized writes reach the carrier
      // before checking the window floor, not the transient pacing backlog.
      await vi.runAllTimersAsync();
      expect(outstanding()).toBeLessThan(fast);
      expect(outstanding()).toBeGreaterThanOrEqual(base);
      stream.close();
      await expect(sending).rejects.toThrow('NODE_STREAM_CANCELLED');
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes a writer limited only by the pool when another stream releases excess', async () => {
    const budget = new StreamBudget();
    let sent = 0;
    const stream = new NodeStream(
      1,
      async (frame) => {
        if (frame.type === 'DATA') sent += frame.bytes.length;
      },
      () => {}
    );
    stream.enableAdaptiveWindow(budget, new StreamBudget());
    await stream.write(new Uint8Array(base));
    stream.receive({ type: 'WINDOW', streamId: 1, bytes: base });
    const others = Array.from({ length: 4 }, () => new StreamCredit());
    for (const other of others) {
      other.enable(budget, 'send');
      for (let i = 0; i < 16 && other.available < base + 2 * 1024 * 1024; i++) {
        const flight = other.available;
        other.reserve(flight);
        other.submit();
        expect(other.refund(flight)).toBe(true);
      }
      expect(other.available).toBeGreaterThanOrEqual(base + 2 * 1024 * 1024);
      other.reserve(base + 2 * 1024 * 1024);
      other.submit();
    }
    const write = stream.write(new Uint8Array(base + 1));
    await vi.waitFor(() => expect(sent).toBe(base * 2));
    others[0]!.release();
    await vi.waitFor(() => expect(sent).toBe(base * 2 + 1), { timeout: 200 });
    await write;
    stream.close();
  });

  it('reserves the base window per stream and reclaims excess on reset', async () => {
    const mux = new NodeStreamMux({ adaptive: true, maxStreams: 5, async send() {} });
    const receive = (frame: NodeStreamFrame) => mux.receive(encodeNodeStreamFrame(frame));
    const openStream = async (streamId: number) => {
      const result = mux.openStream({ kind: 'file', grant: 'ticket' });
      receive({ type: 'OPENED', streamId, adaptive: true });
      return (await result)!;
    };
    const fill = (streamId: number, count: number) => {
      const data = encodeNodeStreamFrame({ type: 'DATA', streamId, bytes: new Uint8Array(32768) });
      for (let i = 0; i < count; i++) mux.receive(data);
    };
    const a = await openStream(1),
      b = await openStream(2),
      c = await openStream(3);
    fill(1, 128);
    fill(2, 128);
    fill(3, 24);
    expect([a.failed, b.failed, c.failed]).toEqual([false, false, false]);
    fill(3, 1);
    expect(c.failed).toBe(true);
    const d = await openStream(4);
    fill(4, 24);
    a.close();
    fill(4, 104);
    expect(d.failed).toBe(false);
    fill(4, 1);
    expect(d.failed).toBe(true);
    mux.disconnect();
  });

  it('does not let a peer acknowledge unsent data after negotiation', async () => {
    const { stream, receive } = await open();
    receive({ type: 'WINDOW', streamId: 1, bytes: 1024 });
    await expect(stream.write(Uint8Array.of(1))).rejects.toThrow('NODE_STREAM_FLOW_INVALID');
  });
});

it('resets a cancelled OPEN when only the send promise confirms submission', async () => {
  const frames: NodeStreamFrame[] = [];
  const sent = Promise.withResolvers<void>();
  const mux = new NodeStreamMux({
    maxStreams: 1,
    async send(bytes) {
      frames.push(decodeNodeStreamFrame(bytes));
      await sent.promise;
    }
  });
  const controller = new AbortController();
  const opening = mux.openStream({ kind: 'file', grant: 'ticket' }, controller.signal);
  controller.abort();
  await expect(opening).rejects.toThrow('NODE_STREAM_CANCELLED');
  expect(frames.map((f) => f.type)).toEqual(['OPEN']);
  sent.resolve();
  await vi.waitFor(() => expect(frames.map((f) => f.type)).toEqual(['OPEN', 'RESET']));
  mux.disconnect();
});

it('orders Relay cancellation before replacing a stream while socket completion is pending', async () => {
  const frames: NodeStreamFrame[] = [];
  const sent = Promise.withResolvers<void>();
  let receive!: (bytes: unknown) => void;
  const ready = openNodeRelayPath({
    maxStreams: 1,
    signal: new AbortController().signal,
    carrier: {
      send(bytes) {
        frames.push(decodeNodeStreamFrame(bytes));
        return sent.promise;
      },
      close() {},
      onClose() {},
      onMessage(handler) {
        receive = handler;
      }
    }
  });
  receive(encodeNodeRelayHandshake({ type: 'RELAY_READY' }));
  const path = await ready;
  const first = new AbortController();
  const request = { kind: 'file', grant: 'ticket' };
  const opening = path.openStream(request, first.signal);
  first.abort();
  const replacement = path.openStream(request, new AbortController().signal);
  const order = frames.map((f) => [f.type, f.streamId]);
  sent.resolve();
  receive(encodeNodeStreamFrame({ type: 'OPENED', streamId: 2 }));
  await expect(opening).rejects.toThrow('NODE_STREAM_CANCELLED');
  await replacement;
  path.close();
  expect(order).toEqual([
    ['OPEN', 1],
    ['RESET', 1],
    ['OPEN', 2]
  ]);
});

describe('RTC send pressure', () => {
  function connection() {
    const frames: NodeStreamFrame[] = [];
    const channel = Object.assign(new EventTarget(), {
      bufferedAmount: 0,
      send: (b: Uint8Array) => frames.push(decodeNodeStreamFrame(b)),
      close: vi.fn()
    });
    const path = bindNodeDirectPath({
      carrier: rtcNodeStreamCarrier(channel as unknown as RTCDataChannel),
      maxStreams: 2
    });
    const attach = async (streamId: number) => {
      const opening = path.openStream(
        { kind: 'file', grant: 'ticket' },
        new AbortController().signal
      );
      channel.dispatchEvent(
        new MessageEvent('message', { data: encodeNodeStreamFrame({ type: 'OPENED', streamId }) })
      );
      return (await opening)!;
    };
    return { path, channel, frames, attach };
  }

  it('disconnects the Direct carrier only after a submitted OPEN goes unanswered', async () => {
    vi.useFakeTimers();
    const { path, channel, frames, attach } = connection();
    try {
      const active = await attach(1);
      channel.bufferedAmount = 1024 * 1024;
      const pending = path.openStream(
        { kind: 'file', grant: 'ticket' },
        new AbortController().signal
      );
      const declined = expect(pending).resolves.toBeUndefined();
      const reading = expect(active[Symbol.asyncIterator]().next()).rejects.toThrow(
        'NODE_STREAM_DISCONNECTED'
      );
      await vi.advanceTimersByTimeAsync(5000);
      expect(path.closed).toBe(false);
      channel.bufferedAmount = 0;
      channel.dispatchEvent(new Event('bufferedamountlow'));
      await vi.advanceTimersByTimeAsync(3000);
      expect(path.closed).toBe(true);
      await Promise.all([declined, reading]);
      expect(channel.close).toHaveBeenCalledOnce();
      expect(frames.map((f) => f.type)).toEqual(['OPEN', 'OPEN']);
    } finally {
      path.close();
      vi.useRealTimers();
    }
  });
  it('declines only the timed-out OPEN and ignores late replies after carrier loss', async () => {
    vi.useFakeTimers();
    const { path, channel, frames } = connection();
    try {
      const signal = new AbortController().signal;
      const first = path.openStream({ kind: 'conversation-file-upload', grant: 'one' }, signal);
      const declined = expect(first).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(100);
      const second = path.openStream({ kind: 'file-download', grant: 'two' }, signal);
      const disconnected = expect(second).rejects.toThrow('NODE_STREAM_DISCONNECTED');
      await vi.advanceTimersByTimeAsync(2899);
      expect(path.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([declined, disconnected]);
      for (const streamId of [1, 2]) {
        channel.dispatchEvent(
          new MessageEvent('message', {
            data: encodeNodeStreamFrame({ type: 'OPENED', streamId })
          })
        );
      }
      await vi.advanceTimersByTimeAsync(100);
      expect(path.closed).toBe(true);
      expect(channel.close).toHaveBeenCalledOnce();
      expect(frames.map(({ type }) => type)).toEqual(['OPEN', 'OPEN']);
    } finally {
      path.close();
      vi.useRealTimers();
    }
  });

  it('keeps the peer after a rejected or cancelled OPEN', async () => {
    vi.useFakeTimers();
    const { path, channel, attach } = connection();
    try {
      const request = { kind: 'file', grant: 'ticket' };
      const controller = new AbortController();
      const denied = path.openStream(request, controller.signal);
      channel.dispatchEvent(
        new MessageEvent('message', {
          data: encodeNodeStreamFrame({ type: 'RESET', streamId: 1, code: 'RESOURCE_DENIED' })
        })
      );
      await expect(denied).rejects.toThrow('RESOURCE_DENIED');
      const cancelled = path.openStream(request, controller.signal);
      controller.abort();
      await expect(cancelled).rejects.toThrow();
      await attach(3);
      await vi.advanceTimersByTimeAsync(5000);
      expect(path.closed).toBe(false);
    } finally {
      path.close();
      vi.useRealTimers();
    }
  });
  it('keeps OPEN IDs increasing when a new writer arrives on the low-water event', async () => {
    const { path, channel, frames } = connection();
    channel.bufferedAmount = 1024 * 1024;
    const request = { kind: 'file', grant: 'ticket' };
    const signal = new AbortController().signal;
    const first = path.openStream(request, signal);
    channel.bufferedAmount = 0;
    channel.dispatchEvent(new Event('bufferedamountlow'));
    const second = path.openStream(request, signal);
    await Promise.resolve();
    for (const streamId of [1, 2])
      channel.dispatchEvent(
        new MessageEvent('message', { data: encodeNodeStreamFrame({ type: 'OPENED', streamId }) })
      );
    await Promise.all([first, second]);
    expect(frames.map((f) => f.streamId)).toEqual([1, 2]);
    path.close();
  });

  it('drops an unsent OPEN and its RESET when cancelled under pressure', async () => {
    const { path, channel, frames, attach } = connection();
    channel.bufferedAmount = 1024 * 1024;
    const controller = new AbortController();
    const opening = path.openStream({ kind: 'file', grant: 'cancelled' }, controller.signal);
    controller.abort();
    await expect(opening).rejects.toThrow('NODE_STREAM_CANCELLED');
    channel.bufferedAmount = 0;
    channel.dispatchEvent(new Event('bufferedamountlow'));
    await attach(2);
    expect(frames.map((f) => [f.type, f.streamId])).toEqual([['OPEN', 2]]);
    path.close();
  });

  it.each(['immediate', 'drained'] as const)(
    'releases a submitted OPEN before replacing it (%s)',
    async (mode) => {
      const { path, frames, channel, attach } = connection();
      const controller = new AbortController();
      if (mode === 'drained') channel.bufferedAmount = 1024 * 1024;
      const opening = path.openStream({ kind: 'file', grant: 'submitted' }, controller.signal);
      if (mode === 'drained') {
        channel.bufferedAmount = 0;
        channel.dispatchEvent(new Event('bufferedamountlow'));
      }
      controller.abort();
      const replacement = attach(2);
      await expect(opening).rejects.toThrow('NODE_STREAM_CANCELLED');
      await replacement;
      expect(frames.map((f) => [f.type, f.streamId])).toEqual([
        ['OPEN', 1],
        ['RESET', 1],
        ['OPEN', 2]
      ]);
      path.close();
    }
  );

  it('allows acknowledgements of earlier DATA but not of a still blocked frame', async () => {
    const { channel, path, attach, frames } = connection();
    const stream = await attach(1);
    await stream.write(Uint8Array.of(1));
    channel.bufferedAmount = 1024 * 1024;
    const writing = stream.write(Uint8Array.of(2));
    const ack = () =>
      channel.dispatchEvent(
        new MessageEvent('message', {
          data: encodeNodeStreamFrame({ type: 'WINDOW', streamId: 1, bytes: 1024 })
        })
      );
    ack();
    expect(stream.failed).toBe(false);
    ack();
    channel.bufferedAmount = 0;
    channel.dispatchEvent(new Event('bufferedamountlow'));
    await expect(writing).rejects.toThrow('NODE_STREAM_FLOW_INVALID');
    expect(frames.map((f) => f.type)).toEqual(['OPEN', 'DATA', 'RESET']);
    expect(path.closed).toBe(false);
    path.close();
  });

  it('coalesces slow consumption behind a blocked timer without losing the tail', async () => {
    vi.useFakeTimers();
    try {
      const { channel, frames, path, attach } = connection();
      const stream = await attach(1);
      const reader = stream[Symbol.asyncIterator]();
      channel.bufferedAmount = 1024 * 1024;
      for (let i = 0; i < 7; i++) {
        channel.dispatchEvent(
          new MessageEvent('message', {
            data: encodeNodeStreamFrame({ type: 'DATA', streamId: 1, bytes: Uint8Array.of(i) })
          })
        );
        await reader.next();
        await vi.advanceTimersByTimeAsync(12);
      }
      channel.bufferedAmount = 0;
      channel.dispatchEvent(new Event('bufferedamountlow'));
      await vi.advanceTimersByTimeAsync(12);
      expect(frames.filter((f) => f.type === 'WINDOW').map((f) => f.bytes)).toEqual([
        1024,
        5 * 1024
      ]);
      path.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not grant new receive credit until a blocked WINDOW is submitted', async () => {
    vi.useFakeTimers();
    try {
      const { channel, path, attach } = connection();
      const stream = await attach(1);
      const reader = stream[Symbol.asyncIterator]();
      channel.bufferedAmount = 1024 * 1024;
      const push = () =>
        channel.dispatchEvent(
          new MessageEvent('message', {
            data: encodeNodeStreamFrame({ type: 'DATA', streamId: 1, bytes: new Uint8Array(32768) })
          })
        );
      for (let i = 0; i < 8; i++) push();
      await reader.next();
      await reader.next();
      await vi.advanceTimersByTimeAsync(12);
      push();
      expect(stream.failed).toBe(true);
      expect(path.closed).toBe(false);
      path.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('finishes reading without sending a blocked WINDOW after peer FIN', async () => {
    const { channel, frames, path, attach } = connection();
    const stream = await attach(1);
    await stream.endWrite();
    channel.bufferedAmount = 1024 * 1024;
    const deliver = (frame: NodeStreamFrame) =>
      channel.dispatchEvent(new MessageEvent('message', { data: encodeNodeStreamFrame(frame) }));
    const reader = stream[Symbol.asyncIterator]();
    for (let i = 0; i < 4; i++) {
      deliver({ type: 'DATA', streamId: 1, bytes: new Uint8Array(32768) });
      await reader.next();
    }
    const done = vi.fn();
    const reading = reader.next().then(done);
    await Promise.resolve();
    deliver({ type: 'FIN', streamId: 1 });
    await vi.waitFor(() => expect(done).toHaveBeenCalledWith({ value: undefined, done: true }), {
      timeout: 250
    });
    channel.bufferedAmount = 0;
    channel.dispatchEvent(new Event('bufferedamountlow'));
    await reading;
    expect(frames.map((f) => f.type)).toEqual(['OPEN', 'FIN']);
    expect(stream.failed).toBe(false);
    expect(path.closed).toBe(false);
    path.close();
  });

  it('allows the reverse direction to finish after peer FIN under pressure', async () => {
    const { path, channel, frames, attach } = connection();
    const stream = await attach(1);
    channel.bufferedAmount = 1024 * 1024;
    const writing = stream.write(Uint8Array.of(1));
    channel.dispatchEvent(
      new MessageEvent('message', { data: encodeNodeStreamFrame({ type: 'FIN', streamId: 1 }) })
    );
    const reader = stream[Symbol.asyncIterator]();
    expect((await reader.next()).done).toBe(true);
    channel.bufferedAmount = 0;
    channel.dispatchEvent(new Event('bufferedamountlow'));
    await writing;
    await Promise.all([stream.endWrite(), stream.endWrite()]);
    await stream.finished;
    expect(frames.map((f) => f.type)).toEqual(['OPEN', 'DATA', 'FIN']);
    expect(stream.failed).toBe(false);
    path.close();
  });

  it('shares the pending FIN outcome between concurrent endWrite calls', async () => {
    const { path, channel, attach } = connection();
    const stream = await attach(1);
    channel.bufferedAmount = 1024 * 1024;
    const outcomes = Promise.allSettled([stream.endWrite(), stream.endWrite()]);
    path.close();
    expect((await outcomes).map((r) => r.status)).toEqual(['rejected', 'rejected']);
  });

  it('keeps a blocked FIN attached until it is sent or fails', async () => {
    const { path, channel, attach } = connection();
    const stream = await attach(1);
    channel.bufferedAmount = 1024 * 1024;
    const ending = stream.endWrite();
    const finished = vi.fn();
    void stream.finished.then(finished);
    channel.dispatchEvent(
      new MessageEvent('message', { data: encodeNodeStreamFrame({ type: 'FIN', streamId: 1 }) })
    );
    await Promise.resolve();
    expect(finished).not.toHaveBeenCalled();
    path.close();
    await expect(ending).rejects.toThrow('NODE_STREAM_DISCONNECTED');
    await stream.finished;
    expect(stream.failed).toBe(true);
  });

  it('cancels a blocked DATA without sending it or disconnecting another stream', async () => {
    const { path, channel, frames, attach } = connection();
    const a = await attach(1),
      b = await attach(2);
    channel.bufferedAmount = 1024 * 1024;
    const send = a.write(Uint8Array.of(1));
    const other = b.write(Uint8Array.of(2));
    a.close();
    await expect(send).rejects.toThrow('NODE_STREAM_CANCELLED');
    channel.bufferedAmount = 0;
    channel.dispatchEvent(new Event('bufferedamountlow'));
    await other;
    expect(frames.filter((f) => f.type === 'DATA').map((f) => f.streamId)).toEqual([2]);
    expect(frames.at(-1)).toMatchObject({ type: 'RESET', streamId: 1 });
    expect(path.closed).toBe(false);
    path.close();
  });

  it('waits for low water, then wakes blocked writers on close', async () => {
    const channel = Object.assign(new EventTarget(), {
      bufferedAmount: 1024 * 1024,
      send: vi.fn(),
      close: vi.fn(),
      readyState: 'open'
    });
    const carrier = rtcNodeStreamCarrier(channel as unknown as RTCDataChannel);
    const pending = carrier.send(Uint8Array.of(1));
    expect(channel.send).not.toHaveBeenCalled();
    channel.bufferedAmount = 0;
    channel.dispatchEvent(new Event('bufferedamountlow'));
    await pending;
    expect(channel.send).toHaveBeenCalledOnce();
    channel.bufferedAmount = 1024 * 1024;
    const interrupted = carrier.send(Uint8Array.of(2));
    channel.dispatchEvent(new Event('close'));
    await expect(interrupted).rejects.toThrow('NODE_STREAM_DISCONNECTED');
    expect(channel.send).toHaveBeenCalledOnce();
  });
});
