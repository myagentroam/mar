import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import type { Worker } from 'playwright';
import { expect, it, vi } from 'vitest';
import { BrowserAudio, audioWorker } from '../../src/browser/browser-audio.js';

// Execute the shipped extension worker with a controlled Chromium message port.
async function fixture() {
  let now = 0;
  type Frame = { target: string; packet: number[] };
  let receive!: (frame: Frame, sender: { url: string }) => void;
  const event = { addListener: vi.fn() };
  const scope = {
    performance: { now: () => now },
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: {
        onInstalled: event,
        onStartup: event,
        onMessage: {
          addListener: (listener: typeof receive) => {
            receive = listener;
          }
        },
        getURL: (path: string) => path,
        sendMessage: async () => []
      },
      offscreen: { hasDocument: async () => true, closeDocument: async () => {} },
      debugger: { getTargets: async () => [] },
      tabs: { onActivated: event, onRemoved: event, onUpdated: event, query: async () => [] }
    }
  };
  runInNewContext(audioWorker, scope);
  const worker = scope as typeof scope & {
    audioEnabled(enabled: boolean): Promise<void>;
    audioRead(version?: number): Promise<Frame[]>;
  };
  await worker.audioEnabled(true);
  return {
    worker,
    push(target: string, value: number) {
      receive({ target, packet: [value] }, { url: 'audio.html' });
    },
    advance(ms: number) {
      now += ms;
    }
  };
}

it('drains short capture stalls in order, one packet per tab per read', async () => {
  const { worker, push, advance } = await fixture();
  for (let i = 1; i <= 3; i++) {
    push('video', i);
    advance(20);
  }
  push('other', 9);
  expect(await worker.audioRead()).toEqual([
    { audience: 0, target: 'video', packet: [1] },
    { audience: 0, target: 'other', packet: [9] }
  ]);
  expect(await worker.audioRead()).toEqual([{ audience: 0, target: 'video', packet: [2] }]);
  expect(await worker.audioRead()).toEqual([{ audience: 0, target: 'video', packet: [3] }]);
});

it('bounds bursts and discards expired and pre-unsubscribe sound', async () => {
  const { worker, push, advance } = await fixture();
  for (let i = 1; i <= 7; i++) push('video', i);
  expect(await worker.audioRead()).toEqual([{ audience: 0, target: 'video', packet: [3] }]);
  advance(100);
  push('live', 8);
  expect(await worker.audioRead()).toEqual([{ audience: 0, target: 'live', packet: [8] }]);
  push('video', 9);
  await worker.audioEnabled(false);
  await worker.audioEnabled(true);
  push('video', 10);
  expect(await worker.audioRead()).toEqual([{ audience: 0, target: 'video', packet: [10] }]);
});

async function sharedAudio() {
  const { worker, push } = await fixture();
  const ready = Promise.withResolvers<void>();
  const read = worker.audioRead;
  worker.audioRead = (version) => {
    const result = read(version);
    ready.resolve();
    return result;
  };
  const port = Object.assign(new EventEmitter(), {
    async evaluate(fn: () => unknown, arg?: number) {
      return runInNewContext('(' + fn.toString() + ')(arg)', Object.assign(worker, { arg }));
    }
  });
  const audio = new BrowserAudio(port as unknown as Worker);
  return { audio, push, ready: ready.promise };
}

it('delivers the first sound to a window joining during a pending silent read', async () => {
  const { audio, push, ready } = await sharedAudio();
  const first = Promise.withResolvers<void>();
  const stop = audio.subscribe(() => first.resolve());
  await ready;
  const packets: number[] = [];
  const leave = audio.subscribe((_, data) => packets.push(data[0]!));
  try {
    push('video', 7);
    await first.promise;
    expect(packets).toEqual([7]);
  } finally {
    stop();
    leave();
    push('video', 8);
  }
});

it('keeps queued packets for a continuous listener but not a rejoining window', async () => {
  const { audio, push, ready } = await sharedAudio();
  const reading = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<void>();
  const live = Promise.withResolvers<void>();
  const continuous: number[] = [],
    rejoined: number[] = [];
  const stop = audio.subscribe((_, data) => {
    continuous.push(data[0]!);
    if (data[0] === 1) reading.resolve();
    if (data[0] === 3) drained.resolve();
    if (data[0] === 4) live.resolve();
  });
  const receive = (_: string, data: Uint8Array) => rejoined.push(data[0]!);
  const leave = audio.subscribe(receive);
  let close = leave;
  try {
    await ready;
    push('video', 1);
    push('video', 2);
    push('video', 3);
    await reading.promise;
    leave();
    close = audio.subscribe(receive);
    leave(); // A late cleanup from the former subscription must not stop the new one.
    await drained.promise;
    push('video', 4);
    await live.promise;
    expect(continuous).toEqual([1, 2, 3, 4]);
    expect(rejoined).toEqual([1, 4]);
  } finally {
    stop();
    close();
    push('video', 5);
  }
});
