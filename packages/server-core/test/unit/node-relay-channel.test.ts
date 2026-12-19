import { EventEmitter } from 'node:events';
import {
  NODE_STREAM_WINDOW_BYTES,
  NODE_RELAY_WINDOW_PROTOCOL,
  NODE_RELAY_WINDOW_BYTES,
  decodeNodeRelayHandshake,
  decodeNodeStreamFrame,
  encodeNodeRelayHandshake,
  encodeNodeStreamFrame
} from '@myagentroam/protocol/node-stream-wire';
import { expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { NodeRelayChannel } from '../../src/node-relay-channel.js';

it.each([
  [true, true],
  [false, true],
  [true, false]
])(
  'requires both WS offers (Node %s, client %s) and resumes consumption feedback on drain',
  async (nodeOffers, clientOffers) => {
    const channel = relayChannel();
    try {
      const node = await attachNode(channel, nodeOffers ? NODE_RELAY_WINDOW_PROTOCOL : '');
      const client = new Carrier(clientOffers ? NODE_RELAY_WINDOW_PROTOCOL : '');
      channel.attachClient(client.socket, 'node', async () => ({ grant: 'node-grant' }));
      client.receive(openFrame());
      await vi.waitFor(() => expect(node.send).toHaveBeenCalledTimes(2));
      const offer = nodeOffers && clientOffers ? { relayWindow: NODE_RELAY_WINDOW_BYTES } : {};
      expect(decodeNodeStreamFrame(node.send.mock.calls[1]![0])).toEqual({
        type: 'OPEN',
        streamId: 1,
        kind: 'terminal',
        grant: 'node-grant',
        ...offer
      });
      node.receive(encodeNodeStreamFrame({ type: 'OPENED', streamId: 1, ...offer }));
      client.bufferedAmount = 256;
      node.receive(encodeNodeStreamFrame({ type: 'DATA', streamId: 1, bytes: Uint8Array.of(1) }));
      const feedback = { type: 'WINDOW', streamId: 1, bytes: 1024 } as const;
      client.receive(encodeNodeStreamFrame(feedback));
      expect(node.send).toHaveBeenCalledTimes(2);
      client.bufferedAmount = 0;
      client.send.mock.calls[2]![2]();
      expect(decodeNodeStreamFrame(node.send.mock.calls[2]![0])).toEqual(feedback);
    } finally {
      channel.close();
    }
  }
);

it('pauses only the uploading socket until the shared Node writer drains', async () => {
  vi.useFakeTimers();
  const channel = relayChannel();
  try {
    const node = await attachNode(channel, NODE_RELAY_WINDOW_PROTOCOL);
    const client = new Carrier(NODE_RELAY_WINDOW_PROTOCOL);
    const idle = new Carrier();
    for (const c of [client, idle])
      channel.attachClient(c.socket, 'node', async () => ({ grant: 'grant' }));
    client.receive(openFrame());
    await vi.waitFor(() => expect(node.send).toHaveBeenCalledTimes(2));
    node.receive(
      encodeNodeStreamFrame({ type: 'OPENED', streamId: 1, relayWindow: NODE_RELAY_WINDOW_BYTES })
    );
    node.ping.mockImplementation(() => node.emit('pong'));
    idle.ping.mockImplementation(() => idle.emit('pong'));
    await vi.advanceTimersByTimeAsync(20000);
    node.bufferedAmount = 256;
    client.receive(encodeNodeStreamFrame({ type: 'DATA', streamId: 1, bytes: Uint8Array.of(1) }));
    expect(client.pause).toHaveBeenCalledOnce();
    expect(idle.pause).not.toHaveBeenCalled();
    // A PONG already on the wire cannot be read while the server has paused this socket.
    await vi.advanceTimersByTimeAsync(20000);
    expect(client.readyState).toBe(client.OPEN);
    node.bufferedAmount = 0;
    node.send.mock.calls[2]![2]();
    expect(client.resume).toHaveBeenCalledOnce();
    expect(idle.resume).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20000);
    expect(client.ping).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20000);
    expect(client.readyState).toBe(3);
  } finally {
    channel.close();
    vi.useRealTimers();
  }
});

it('stops concurrent first flights before each socket adds another DATA frame', async () => {
  const channel = new NodeRelayChannel({
    admitNode: async () => () => true,
    canWaitForNode: () => true,
    maxStreams: { perClient: 1, perNode: 4 },
    maxBufferedBytes: 1024
  });
  try {
    const node = await attachNode(channel);
    const [writer, other, download, opening] = [
      new Carrier(),
      new Carrier(),
      new Carrier(),
      new Carrier()
    ] as const;
    for (const c of [writer, other, download, opening]) {
      channel.attachClient(c.socket, 'node', async () => ({ grant: 'grant' }));
      c.receive(openFrame());
    }
    await vi.waitFor(() => expect(node.send).toHaveBeenCalledTimes(5));
    const opened = (streamId: number) =>
      node.receive(encodeNodeStreamFrame({ type: 'OPENED', streamId }));
    opened(1);
    opened(2);
    opened(3);
    download.receive(encodeNodeStreamFrame({ type: 'FIN', streamId: 1 }));
    node.bufferedAmount = 256;
    writer.receive(encodeNodeStreamFrame({ type: 'DATA', streamId: 1, bytes: Uint8Array.of(1) }));
    expect(other.isPaused).toBe(true);
    expect(download.isPaused).toBe(false);
    expect(opening.isPaused).toBe(false);
    opened(4);
    expect(opening.isPaused).toBe(true);
    node.receive(encodeNodeStreamFrame({ type: 'RESET', streamId: 2, code: 'CANCELLED' }));
    expect(other.isPaused).toBe(false);
    expect(writer.isPaused).toBe(true);
    channel.disconnectNode('node');
    expect(writer.isPaused).toBe(false);
    expect(opening.isPaused).toBe(false);
  } finally {
    channel.close();
  }
});

it('avoids queuing a shared deflater behind a full flight of client inflaters', async () => {
  const channel = new NodeRelayChannel({
    admitNode: async () => () => true,
    canWaitForNode: () => true,
    maxStreams: { perClient: 1, perNode: 3 },
    maxBufferedBytes: 4 * NODE_STREAM_WINDOW_BYTES
  });
  try {
    const node = await attachNode(channel);
    const open = async (streamId: number) => {
      const client = new Carrier();
      channel.attachClient(client.socket, 'node', async () => ({ grant: 'grant' }));
      client.receive(openFrame());
      await vi.waitFor(() =>
        expect(decodeNodeStreamFrame(node.send.mock.calls.at(-1)![0])).toMatchObject({
          type: 'OPEN',
          streamId
        })
      );
      node.receive(encodeNodeStreamFrame({ type: 'OPENED', streamId }));
      return client;
    };
    const writer = await open(1);
    const compression = () => {
      writer.receive(
        encodeNodeStreamFrame({ type: 'DATA', streamId: 1, bytes: new Uint8Array(4096) })
      );
      return node.send.mock.calls.at(-1)![1].compress;
    };
    expect(compression()).toBe(true);
    await open(2);
    const last = await open(3);
    expect(compression()).toBe(false);
    last.terminate();
    expect(compression()).toBe(true);
  } finally {
    channel.close();
  }
});

it('keeps one full client flight below the socket cap and reuses grants after cancellation', async () => {
  const cap = 8 * 1024 * 1024;
  const channel = new NodeRelayChannel({
    admitNode: async () => () => true,
    canWaitForNode: () => true,
    maxStreams: { perClient: 24, perNode: 256 },
    maxBufferedBytes: cap
  });
  try {
    const node = await attachNode(channel, NODE_RELAY_WINDOW_PROTOCOL);
    const client = new Carrier(NODE_RELAY_WINDOW_PROTOCOL);
    channel.attachClient(client.socket, 'node', async () => ({ grant: 'grant' }));
    const open = (streamId: number) =>
      client.receive(encodeNodeStreamFrame({ type: 'OPEN', kind: 'file', grant: 'x', streamId }));
    for (let id = 1; id <= 24; id++) open(id);
    await vi.waitFor(() => expect(node.send).toHaveBeenCalledTimes(25));
    client.send.mockImplementation((bytes: Uint8Array) => {
      client.bufferedAmount += bytes.length;
    });
    for (const [raw] of node.send.mock.calls.slice(1)) {
      const frame = decodeNodeStreamFrame(raw);
      if (frame.type !== 'OPEN') throw new Error('Expected OPEN');
      const { streamId, relayWindow } = frame;
      node.receive(
        encodeNodeStreamFrame({ type: 'OPENED', streamId, ...(relayWindow ? { relayWindow } : {}) })
      );
      const data = encodeNodeStreamFrame({ type: 'DATA', streamId, bytes: new Uint8Array(32768) });
      for (let i = 0; i < (relayWindow ?? 262144); i += 32768) node.receive(data);
    }
    expect(client.readyState).toBe(client.OPEN);
    expect(client.bufferedAmount).toBeGreaterThan(7 * 1024 * 1024);
    client.receive(encodeNodeStreamFrame({ type: 'RESET', streamId: 1, code: 'CANCELLED' }));
    open(25);
    await vi.waitFor(() =>
      expect(decodeNodeStreamFrame(node.send.mock.calls.at(-1)![0])).toMatchObject({
        type: 'OPEN',
        relayWindow: NODE_RELAY_WINDOW_BYTES
      })
    );
  } finally {
    channel.close();
  }
});

it('accounts for both relay legs and records backpressure without sending the rejected frame', async () => {
  const record = vi.fn();
  const backpressure = vi.fn();
  const channel = new NodeRelayChannel({
    admitNode: async () => () => true,
    canWaitForNode: () => true,
    maxStreams: { perClient: 1, perNode: 1 },
    maxBufferedBytes: 1_024,
    traffic: { record, backpressure }
  });
  const node = new Carrier();
  const client = new Carrier();
  try {
    channel.attachNode(node.socket);
    node.receive(
      encodeNodeRelayHandshake({
        type: 'RELAY_AUTH',
        nodeId: 'node',
        credential: 'fixture',
        controlBinding: 'binding'
      })
    );
    await vi.waitFor(() => expect(node.send).toHaveBeenCalledOnce());
    channel.attachClient(client.socket, 'node', async () => ({ grant: 'node-grant' }));
    const open = encodeNodeStreamFrame({
      type: 'OPEN',
      streamId: 1,
      kind: 'terminal',
      grant: 'client-grant'
    });
    client.receive(open);
    await vi.waitFor(() => expect(node.send).toHaveBeenCalledTimes(2));
    node.receive(encodeNodeStreamFrame({ type: 'OPENED', streamId: 1 }));
    record.mockClear();

    const toNode = encodeNodeStreamFrame({ type: 'DATA', streamId: 1, bytes: Uint8Array.of(1) });
    const toClient = encodeNodeStreamFrame({
      type: 'DATA',
      streamId: 1,
      bytes: Uint8Array.of(2, 3)
    });
    client.receive(toNode);
    node.receive(toClient);
    expect(record.mock.calls).toEqual([
      ['in', toNode.length],
      ['out', toNode.length],
      ['in', toClient.length],
      ['out', toClient.length]
    ]);

    client.bufferedAmount = 1_024;
    node.receive(toClient);
    expect(backpressure).toHaveBeenCalledExactlyOnceWith(1_024 + toClient.length);
    expect(client.readyState).toBe(3);
    expect(node.readyState).toBe(1);
    expect(client.send).toHaveBeenCalledTimes(3); // READY, OPENED, one DATA.
  } finally {
    channel.close();
  }
});

it.each(['startup', 'data reconnect'])(
  'waits before READY during Node %s, then admits OPEN once',
  async (phase) => {
    const channel = relayChannel();
    try {
      if (phase === 'data reconnect') {
        const first = await attachNode(channel);
        first.terminate();
      }
      const client = new Carrier();
      const authorize = vi.fn(async () => ({ grant: 'node-grant' }));
      channel.attachClient(client.socket, 'node', authorize);
      expect(client.readyState).toBe(client.OPEN);
      expect(client.send).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();

      const node = await attachNode(channel);
      expect(decodeNodeRelayHandshake(client.send.mock.calls[0]![0])).toEqual({
        type: 'RELAY_READY'
      });
      client.receive(openFrame());
      await vi.waitFor(() => expect(node.send).toHaveBeenCalledTimes(2));
      expect(decodeNodeStreamFrame(node.send.mock.calls[1]![0])).toMatchObject({
        type: 'OPEN',
        grant: 'node-grant'
      });
      expect(authorize).toHaveBeenCalledOnce();
    } finally {
      channel.close();
    }
  }
);

it('fails offline immediately and removes waiting admissions on deadline, disconnect or early OPEN', async () => {
  vi.useFakeTimers();
  let online = false;
  const channel = relayChannel(() => online);
  const authorize = vi.fn(async () => ({ grant: 'node-grant' }));
  try {
    const connect = () => {
      const client = new Carrier();
      channel.attachClient(client.socket, 'node', authorize);
      return client;
    };
    const offline = connect();
    expect(offline.close).toHaveBeenCalledWith(4004, 'NODE_OFFLINE');
    online = true;
    const early = connect();
    early.receive(openFrame());
    expect(early.close).toHaveBeenCalledWith(4002, 'NODE_RELAY_FRAME_INVALID');
    const disconnected = connect();
    channel.disconnectNode('node');
    expect(disconnected.close).toHaveBeenCalledWith(4004, 'NODE_OFFLINE');
    const cancelled = connect();
    cancelled.terminate();
    const expired = connect();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(expired.readyState).toBe(expired.OPEN);
    await vi.advanceTimersByTimeAsync(1);
    expect(expired.close).toHaveBeenCalledWith(4004, 'NODE_OFFLINE');

    await attachNode(channel);
    for (const client of [offline, early, disconnected, cancelled, expired])
      expect(client.send).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
  } finally {
    channel.close();
    vi.useRealTimers();
  }
});

function relayChannel(canWaitForNode = () => true) {
  return new NodeRelayChannel({
    admitNode: async () => () => true,
    canWaitForNode,
    maxStreams: { perClient: 1, perNode: 1 },
    maxBufferedBytes: 1_024
  });
}

async function attachNode(channel: NodeRelayChannel, protocol = '') {
  const node = new Carrier(protocol);
  channel.attachNode(node.socket);
  node.receive(
    encodeNodeRelayHandshake({
      type: 'RELAY_AUTH',
      nodeId: 'node',
      credential: 'fixture',
      controlBinding: 'binding'
    })
  );
  await channel.drainAuthentications();
  return node;
}

function openFrame() {
  return encodeNodeStreamFrame({
    type: 'OPEN',
    streamId: 1,
    kind: 'terminal',
    grant: 'client-grant'
  });
}

class Carrier extends EventEmitter {
  constructor(readonly protocol = '') {
    super();
  }
  readonly OPEN = 1;
  readyState = this.OPEN;
  bufferedAmount = 0;
  readonly send = vi.fn();
  readonly ping = vi.fn();
  isPaused = false;
  readonly pause = vi.fn(() => {
    this.isPaused = true;
  });
  readonly resume = vi.fn(() => {
    this.isPaused = false;
  });

  get socket(): WebSocket {
    return this as unknown as WebSocket;
  }

  receive(bytes: Uint8Array): void {
    this.emit('message', Buffer.from(bytes), true);
  }

  readonly close = vi.fn((_code?: number, _reason?: string) => this.terminate());

  terminate(): void {
    if (this.readyState !== this.OPEN) return;
    this.readyState = 3;
    this.emit('close');
  }
}
