import { createMaintainedDirectTransport } from '../../src/service/direct-transport-recovery.js';
import { createHash } from 'node:crypto';
import { encodeUploadOffset } from '@myagentroam/protocol/file-upload-stream';
import {
  decodeNodeStreamFrame,
  encodeNodeStreamFrame
} from '@myagentroam/protocol/node-stream-wire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceDirectDownloadStream } from '../../src/service/workspace-direct-download-stream-service.js';
import {
  directFileContentRevision,
  readWorkspaceDirectFileRange
} from '../../src/service/workspace-direct-file-read-service.js';
import {
  createWorkspaceDirectObjectUrlSink,
  revokeWorkspaceDirectObjectUrl
} from '../../src/service/workspace-direct-object-url-service.js';
import {
  classifySelectedCandidatePair,
  createWorkspaceDirectTransferService
} from '../../src/service/workspace-direct-transfer-service.js';

function stubPreviewStorage(
  writable: unknown,
  getFile: () => Promise<File>,
  removeEntry: (name: string) => Promise<void>,
  entries: readonly string[] = []
) {
  const held = new Set<string>();
  const directory = {
    getDirectoryHandle: async () => directory,
    getFileHandle: async () => ({ createWritable: async () => writable, getFile }),
    removeEntry,
    async *entries() {
      for (const name of entries) yield [name, { kind: 'file' }];
    }
  };
  vi.stubGlobal('navigator', {
    storage: { getDirectory: async () => directory },
    locks: {
      async request(name: string, options: unknown, next?: (lock: unknown) => unknown) {
        const callback = (next ?? options) as (lock: unknown) => unknown;
        if (held.has(name)) return callback(null);
        held.add(name);
        try {
          return await callback({ name });
        } finally {
          held.delete(name);
        }
      }
    }
  });
  return held;
}

class FakeDataChannel extends EventTarget {
  bufferedAmount = 0;
  readyState = 'open' as RTCDataChannelState;
  binaryType: BinaryType = 'arraybuffer';
  ordered = true;
  maxRetransmits: number | null = null;
  maxPacketLifeTime: number | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  readonly sent: unknown[] = [];
  constructor(readonly label = '') {
    super();
  }
  send(value: unknown): void {
    this.sent.push(value);
  }
  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.();
    this.dispatchEvent(new Event('close'));
  }
  receive(data: unknown): void {
    this.onmessage?.(new MessageEvent('message', { data }));
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

async function openUploadStream(channel: FakeDataChannel, offset: number, streamId = 1) {
  await vi.waitFor(() =>
    expect(channel.sent.map(decodeNodeStreamFrame)).toContainEqual({
      type: 'OPEN',
      streamId,
      kind: 'file-upload',
      grant: 'g'.repeat(32)
    })
  );
  channel.receive(encodeNodeStreamFrame({ type: 'OPENED', streamId }).buffer);
  channel.receive(
    encodeNodeStreamFrame({ type: 'DATA', streamId, bytes: encodeUploadOffset(offset) }).buffer
  );
  await vi.waitFor(() =>
    expect(channel.sent.map(decodeNodeStreamFrame)).toContainEqual({ type: 'FIN', streamId })
  );
}

function completeUploadStream(channel: FakeDataChannel, offset: number, streamId = 1) {
  channel.receive(
    encodeNodeStreamFrame({ type: 'DATA', streamId, bytes: encodeUploadOffset(offset) }).buffer
  );
  channel.receive(encodeNodeStreamFrame({ type: 'FIN', streamId }).buffer);
}

class FakePeerConnection extends EventTarget {
  localDescription: RTCSessionDescription | null = null;
  remoteDescription: RTCSessionDescription | null = null;
  connectionState = 'new' as RTCPeerConnectionState;
  onicecandidate: RTCPeerConnection['onicecandidate'] = null;
  onconnectionstatechange: RTCPeerConnection['onconnectionstatechange'] = null;
  ondatachannel: RTCPeerConnection['ondatachannel'] = null;
  readonly channels: FakeDataChannel[] = [];
  stats = new Map<string, unknown>();
  constructor(
    private readonly offerSdp = `v=0\r\na=fingerprint:sha-256 ${'AA:'.repeat(31)}AA\r\n`
  ) {
    super();
  }
  createDataChannel(label: string): RTCDataChannel {
    const channel = new FakeDataChannel(label);
    this.channels.push(channel);
    return channel as unknown as RTCDataChannel;
  }
  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: this.offerSdp };
  }
  async setLocalDescription(value: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = value as RTCSessionDescription;
  }
  async setRemoteDescription(value: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = value as RTCSessionDescription;
  }
  async addIceCandidate(): Promise<void> {}
  async getStats(): Promise<RTCStatsReport> {
    return this.stats as unknown as RTCStatsReport;
  }
  close(): void {
    this.connectionState = 'closed';
  }
  connected(): void {
    this.changeState('connected');
  }
  changeState(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    this.onconnectionstatechange?.call(
      this as unknown as RTCPeerConnection,
      new Event('connectionstatechange')
    );
  }
  incoming(channel: FakeDataChannel): void {
    this.ondatachannel?.call(
      this as unknown as RTCPeerConnection,
      { channel } as unknown as RTCDataChannelEvent
    );
  }
}

function fixture(ids: string[], overrides: Record<string, unknown> = {}) {
  const sent: unknown[] = [];
  const peers: FakePeerConnection[] = [];
  const options: Parameters<typeof createWorkspaceDirectTransferService>[0] = {
    send: (message) => {
      sent.push(message);
      return true;
    },
    randomId: () => ids.shift() ?? 'fallback-request',
    createPeerConnection: () => {
      const peer = new FakePeerConnection();
      peers.push(peer);
      return peer as unknown as RTCPeerConnection;
    },
    ...overrides
  };
  const service: ReturnType<typeof createWorkspaceDirectTransferService> =
    overrides.shouldRetryProbe
      ? createMaintainedDirectTransport({
          ...options,
          shouldRetryProbe: () => true,
          rediscover: async (nodeId) => {
            void service.ensureTransport(nodeId, 'generation-1');
          },
          ...overrides
        })
      : createWorkspaceDirectTransferService(options);
  return { service, sent, peers };
}

function prepareTransport(
  f: ReturnType<typeof fixture>,
  requestId = 'transport-request',
  directSessionId = 'transport-session',
  nodeGeneration = 'generation-1'
) {
  f.service.handle({
    type: 'direct.prepared',
    requestId,
    directSessionId,
    nodeId: 'node-1',
    nodeGeneration,
    purpose: 'TRANSPORT',
    expiresAt: Date.now() + 60_000
  });
}

async function connect(f: ReturnType<typeof fixture>) {
  const pending = f.service.ensureTransport('node-1', 'generation-1');
  prepareTransport(f);
  await vi.waitFor(() => expect(f.peers).toHaveLength(1));
  f.peers[0]!.connected();
  f.service.handle({ type: 'direct.opened', directSessionId: 'transport-session', offset: 0 });
  await expect(pending).resolves.toBe('DIRECT_AVAILABLE');
}

describe('Workspace direct transfer browser service', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('does not announce Direct until the shared DataChannel opens', async () => {
    const onTransportReady = vi.fn();
    const f = fixture(['transport-request'], { onTransportReady });
    try {
      const pending = f.service.ensureTransport('node-1', 'generation-1');
      prepareTransport(f);
      const peer = f.peers[0]!;
      const channel = peer.channels[0]!;
      channel.readyState = 'connecting';
      peer.connected();
      f.service.handle({ type: 'direct.opened', directSessionId: 'transport-session', offset: 0 });

      expect(f.service.result('node-1', 'generation-1')).toBe('RELAY_ONLY');
      expect(f.service.acquireTerminalTransport('node-1', 'generation-1')).toBeUndefined();
      expect(onTransportReady).not.toHaveBeenCalled();

      channel.readyState = 'open';
      channel.dispatchEvent(new Event('open'));
      await expect(pending).resolves.toBe('DIRECT_AVAILABLE');
      expect(onTransportReady).toHaveBeenCalledExactlyOnceWith('node-1');
    } finally {
      f.service.close();
    }
  });

  it('makes only one prepare attempt without an owner requesting reconnection', async () => {
    vi.useFakeTimers();
    const f = fixture(['only', 'unexpected'], { probeTimeoutMs: 10 });
    try {
      const pending = f.service.ensureTransport('node-1', 'generation-1');
      await vi.advanceTimersByTimeAsync(60000);
      expect(f.sent).toHaveLength(1);
      await expect(pending).resolves.toBe('RELAY_ONLY');
    } finally {
      f.service.close();
    }
  });
  it('expires each owner-requested attempt when signaling succeeds but the DataChannel never opens', async () => {
    vi.useFakeTimers();
    const f = fixture(['transport-request-1', 'transport-request-2'], { probeTimeoutMs: 100 });
    try {
      for (const attempt of [1, 2]) {
        const pending = f.service.ensureTransport('node-1', 'generation-1');
        const session = `transport-session-${attempt}`;
        prepareTransport(f, `transport-request-${attempt}`, session);
        const peer = f.peers[attempt - 1]!;
        const channel = peer.channels[0]!;
        channel.readyState = 'connecting';
        peer.connected();
        f.service.handle({ type: 'direct.opened', directSessionId: session, offset: 0 });
        await vi.advanceTimersByTimeAsync(99);
        expect(channel.readyState).toBe('connecting');
        await vi.advanceTimersByTimeAsync(1);
        expect(channel.readyState).toBe('closed');
        await expect(pending).resolves.toBe('RELAY_ONLY');
      }
      expect(f.service.acquireTerminalTransport('node-1', 'generation-1')).toBeUndefined();
    } finally {
      f.service.releaseTransport('node-1');
      f.service.close();
    }
  });

  it.each(['peer', 'channel'])('releases a prepared lease if %s creation fails', async (stage) => {
    const peer = new FakePeerConnection();
    const lost = vi.fn();
    const fail = () => {
      throw new Error('DIRECT_CONNECTION_FAILED');
    };
    vi.spyOn(peer, 'createDataChannel').mockImplementation(fail);
    const f = fixture(['transport-request'], {
      createPeerConnection: stage === 'peer' ? fail : () => peer,
      onTransportLost: lost
    });
    try {
      const pending = f.service.ensureTransport('node-1', 'generation-1');
      prepareTransport(f);
      await expect(pending).resolves.toBe('RELAY_ONLY');
      expect(f.sent).toContainEqual({
        type: 'direct.cancel',
        directSessionId: 'transport-session'
      });
      if (stage === 'channel') expect(peer.connectionState).toBe('closed');
      expect(lost).toHaveBeenCalledExactlyOnceWith('node-1', 'generation-1');
    } finally {
      f.service.close();
    }
  });
  it('does not signal a retired peer when local description completes late', async () => {
    const f = fixture(['transport-request']);
    try {
      const pending = f.service.ensureTransport('node-1', 'generation-1');
      prepareTransport(f);
      const peer = f.peers[0]!;
      f.service.releaseTransport('node-1');
      await expect(pending).resolves.toBe('RELAY_ONLY');
      peer.connected();
      await Promise.resolve();
      expect(f.sent.map((message) => (message as { type: string }).type)).toEqual([
        'direct.prepare',
        'direct.cancel'
      ]);
    } finally {
      f.service.close();
    }
  });
  it('does not let a late prepare from the old Node generation replace the new carrier', async () => {
    vi.useFakeTimers();
    const f = fixture(['old-request', 'new-request'], { probeTimeoutMs: 20 });
    try {
      const old = f.service.ensureTransport('node-1', 'generation-1');
      const current = f.service.ensureTransport('node-1', 'generation-2');
      expect(f.service.ensureTransport('node-1', 'generation-2')).toBe(current);
      prepareTransport(f, 'new-request', 'new-session', 'generation-2');
      const peer = f.peers[0]!;
      peer.channels[0]!.readyState = 'connecting';
      peer.connected();
      f.service.handle({ type: 'direct.opened', directSessionId: 'new-session', offset: 0 });

      prepareTransport(f, 'old-request', 'old-session');
      expect(f.sent).toContainEqual({ type: 'direct.cancel', directSessionId: 'old-session' });
      expect(f.peers).toHaveLength(1);
      await expect(old).resolves.toBe('RELAY_ONLY');

      peer.channels[0]!.readyState = 'open';
      peer.channels[0]!.dispatchEvent(new Event('open'));
      await expect(current).resolves.toBe('DIRECT_AVAILABLE');
      const lease = f.service.acquireTerminalTransport('node-1', 'generation-2');
      expect(lease?.transportSessionId).toBe('new-session');
      lease?.release();
      await vi.advanceTimersByTimeAsync(40);
      expect(
        f.sent.filter((message) => (message as { type?: string }).type === 'direct.prepare')
      ).toHaveLength(2);
    } finally {
      f.service.close();
    }
  });

  it('hands off a Node-created desktop channel once, regardless of arrival order', async () => {
    const f = fixture(['transport-request']);
    await connect(f);
    const desktop = f.service.acquireDesktopTransport('node-1', 'generation-1')!;
    const peer = f.peers[0]!;
    const early = new FakeDataChannel('mar-desktop-attachment-1');
    peer.incoming(early);
    await expect(desktop.waitChannel('attachment-1', new AbortController().signal)).resolves.toBe(
      early
    );
    const duplicate = new FakeDataChannel('mar-desktop-attachment-1');
    peer.incoming(duplicate);
    expect(duplicate.readyState).toBe('closed');
    const pending = desktop.waitChannel('attachment-2', new AbortController().signal);
    const late = new FakeDataChannel('mar-desktop-attachment-2');
    peer.incoming(late);
    await expect(pending).resolves.toBe(late);
    f.service.releaseTransport('node-1');
    expect(peer.connectionState).toBe('connected');
    early.close();
    late.close();
    desktop.release();
    expect(peer.connectionState).toBe('closed');
    f.service.close();
  });

  it('closes invalid or premature channels and cancels waiters on replacement', async () => {
    const f = fixture(['transport-request']);
    await connect(f);
    const desktop = f.service.acquireDesktopTransport('node-1', 'generation-1')!;
    const peer = f.peers[0]!;
    const unreliable = new FakeDataChannel('mar-desktop-attachment-1');
    unreliable.ordered = false;
    peer.incoming(unreliable);
    expect(unreliable.readyState).toBe('closed');
    const premature = new FakeDataChannel('mar-desktop-attachment-2');
    peer.incoming(premature);
    premature.receive(new Uint8Array([1]));
    expect(premature.readyState).toBe('closed');
    const pending = desktop.waitChannel('attachment-3', new AbortController().signal);
    const rejected = expect(pending).rejects.toThrow('DIRECT_NODE_INVALIDATED');
    f.service.invalidateNode('node-1');
    await rejected;
    desktop.release();
    f.service.close();
  });

  it('keeps a connected transport and reuses it without another prepare', async () => {
    const f = fixture(['transport-request']);
    await connect(f);
    expect(f.service.isConnected('node-1', 'generation-1')).toBe(true);
    expect(f.peers[0]!.channels[0]?.label).toBe('mar-node-stream');
    expect(f.peers[0]!.channels[0]?.readyState).toBe('open');
    await expect(f.service.ensureTransport('node-1', 'generation-1')).resolves.toBe(
      'DIRECT_AVAILABLE'
    );
    expect(f.peers).toHaveLength(1);
    expect(
      f.sent.filter((value) => (value as { type?: string }).type === 'direct.prepare')
    ).toHaveLength(1);
    f.service.close();
    expect(f.peers[0]!.channels[0]?.readyState).toBe('closed');
  });

  it('fails active reads and starts one recovery on peer loss without a Server broadcast', async () => {
    vi.useFakeTimers();
    const rediscover = vi.fn(async () => {});
    const f = fixture(['transport-request'], {
      rediscover,
      shouldRetryProbe: () => true,
      probeRetryDelaysMs: [10]
    });
    await connect(f);
    const binding = f.service.acquireTerminalTransport('node-1', 'generation-1')!;
    try {
      const peer = f.peers[0]!;
      const path = binding.streamPath!;
      const opening = path.openStream(
        { kind: 'conversation-file-download', grant: 'grant' },
        new AbortController().signal
      );
      peer.channels[0]!.receive(encodeNodeStreamFrame({ type: 'OPENED', streamId: 1 }).buffer);
      const stream = (await opening)!;
      const read = expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow(
        'NODE_STREAM_DISCONNECTED'
      );
      peer.changeState('disconnected');
      expect(path.closed).toBe(true);
      await read;
      expect(f.service.result('node-1', 'generation-1')).toBe('STALE');
      await vi.advanceTimersByTimeAsync(10);
      expect(rediscover).toHaveBeenCalledExactlyOnceWith('node-1');
      expect(peer.channels[0]!.sent.map(decodeNodeStreamFrame)).toHaveLength(1);
    } finally {
      binding.release();
      f.service.close();
    }
  });
  it.each(['sync', 'delayed'])(
    'reports a silent OPEN timeout once with %s channel close and does not replay it after release',
    async (delivery) => {
      vi.useFakeTimers();
      const rediscover = vi.fn(async () => {});
      const f = fixture(['transport-request'], {
        shouldRetryProbe: () => true,
        rediscover,
        probeRetryDelaysMs: [10]
      });
      await connect(f);
      const channel = f.peers[0]!.channels[0]!;
      if (delivery === 'delayed')
        vi.spyOn(channel, 'close').mockImplementation(() => {
          channel.readyState = 'closing';
        });
      const binding = f.service.acquireTerminalTransport('node-1', 'generation-1')!;
      try {
        const pending = binding.streamPath!.openStream(
          { kind: 'conversation-file-download', grant: 'grant' },
          new AbortController().signal
        );
        const declined = expect(pending).resolves.toBeUndefined();
        await vi.advanceTimersByTimeAsync(3000);
        await declined;
        expect(f.service.isConnected('node-1', 'generation-1')).toBe(false);
        expect(f.peers[0]!.connectionState).toBe('closed');
        expect(f.peers[0]!.channels[0]!.sent).toHaveLength(1);
        f.service.releaseTransport('node-1');
        await vi.advanceTimersByTimeAsync(11);
        expect(rediscover).not.toHaveBeenCalled();
      } finally {
        binding.release();
        f.service.close();
      }
    }
  );
  it('opens separate byte streams on the channel that established ICE', async () => {
    const f = fixture(['transport-request']);
    await connect(f);
    try {
      const terminal = f.service.acquireTerminalTransport('node-1', 'generation-1')!;
      const file = f.service.acquireTerminalTransport('node-1', 'generation-1')!;
      const peer = f.peers[0]!;
      const carrier = peer.channels[0]!;
      const signal = new AbortController().signal;
      const path = terminal.streamPath!;
      expect(file.streamPath).toBe(path);
      const terminalStream = path.openStream(
        { kind: 'terminal', grant: 'terminal-ticket' },
        signal
      );
      const fileStream = path.openStream({ kind: 'file', grant: 'file-ticket' }, signal);
      expect(carrier.sent.map(decodeNodeStreamFrame)).toEqual([
        { type: 'OPEN', streamId: 1, kind: 'terminal', grant: 'terminal-ticket' },
        { type: 'OPEN', streamId: 2, kind: 'file', grant: 'file-ticket' }
      ]);
      carrier.receive(encodeNodeStreamFrame({ type: 'OPENED', streamId: 1 }).buffer);
      carrier.receive(encodeNodeStreamFrame({ type: 'OPENED', streamId: 2 }).buffer);
      (await terminalStream)!.close();
      terminal.release();
      expect(terminal.streamPath).toBeUndefined();
      await (await fileStream)!.write(Uint8Array.of(0, 255, 42));
      expect(carrier.sent.slice(2).map(decodeNodeStreamFrame)).toEqual([
        { type: 'RESET', streamId: 1, code: 'NODE_STREAM_CANCELLED' },
        { type: 'DATA', streamId: 2, bytes: Uint8Array.of(0, 255, 42) }
      ]);
      expect(peer.channels).toHaveLength(1);
      expect(carrier.readyState).toBe('open');
      file.release();
      carrier.close();
      expect(path.closed).toBe(true);
      expect(f.service.isConnected('node-1', 'generation-1')).toBe(false);
      expect(peer.connectionState).toBe('closed');
    } finally {
      f.service.close();
    }
  });

  it('exposes the selected candidate pair network category after connecting', async () => {
    const f = fixture(['transport-request']);
    const pending = f.service.ensureTransport('node-1', 'generation-1');
    f.service.handle({
      type: 'direct.prepared',
      requestId: 'transport-request',
      directSessionId: 'transport-session',
      nodeId: 'node-1',
      nodeGeneration: 'generation-1',
      purpose: 'TRANSPORT',
      expiresAt: Date.now() + 60_000
    });
    await vi.waitFor(() => expect(f.peers).toHaveLength(1));
    f.peers[0]!.stats = new Map([
      ['transport', { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' }],
      [
        'pair',
        {
          id: 'pair',
          type: 'candidate-pair',
          localCandidateId: 'local',
          remoteCandidateId: 'remote'
        }
      ],
      [
        'local',
        {
          id: 'local',
          address: '192.168.1.20',
          protocol: 'udp',
          networkType: 'ethernet'
        }
      ],
      ['remote', { id: 'remote', address: '192.168.1.30', protocol: 'udp' }]
    ]);
    f.peers[0]!.connected();
    f.service.handle({ type: 'direct.opened', directSessionId: 'transport-session', offset: 0 });
    await expect(pending).resolves.toBe('DIRECT_AVAILABLE');

    await vi.waitFor(() =>
      expect(f.service.networkInfo('node-1', 'generation-1')).toEqual({
        scope: 'PRIVATE',
        ipVersion: 'IPV4',
        protocol: 'UDP',
        interfaceType: 'ETHERNET'
      })
    );
    f.service.close();
  });

  it('retires a pending probe without preparing the invalidated generation again', async () => {
    const f = fixture(['first', 'second']);
    const pending = f.service.ensureTransport('node-1', 'generation-1');
    f.service.invalidateNode('node-1');
    try {
      expect(f.sent).toHaveLength(1);
      await expect(pending).resolves.toBe('RELAY_ONLY');
    } finally {
      f.service.close();
    }
  });

  it.each(['invalidateNode', 'invalidateNetwork', 'close'] as const)(
    'does not restart a retired peer after %s',
    async (action) => {
      vi.useFakeTimers();
      const rediscover = vi.fn(async () => {});
      const f = fixture(['transport-request'], {
        shouldRetryProbe: () => true,
        probeRetryDelaysMs: [10],
        rediscover
      });
      try {
        await connect(f);
        f.service[action]('node-1');
        await vi.advanceTimersByTimeAsync(11);
        expect(rediscover).not.toHaveBeenCalled();
      } finally {
        f.service.close();
      }
    }
  );

  it('releases an idle transport without scheduling a retry', async () => {
    vi.useFakeTimers();
    const f = fixture(['transport-request'], {
      shouldRetryProbe: () => true,
      probeRetryDelaysMs: [10]
    });
    await connect(f);

    f.service.releaseTransport('node-1');
    await vi.advanceTimersByTimeAsync(10);

    expect(f.peers[0]!.connectionState).toBe('closed');
    expect(f.service.result('node-1', 'generation-1')).toBe('STALE');
    expect(
      f.sent.filter((value) => (value as { type?: string }).type === 'direct.prepare')
    ).toHaveLength(1);
  });

  it('notifies the connection owner once when a failed probe later recovers', async () => {
    vi.useFakeTimers();
    const onTransportReady = vi.fn();
    const f = fixture(['failed-one', 'transport-request'], {
      onTransportReady,
      probeTimeoutMs: 100,
      probeRetryDelaysMs: [10],
      shouldRetryProbe: () => true
    });
    try {
      const failed = f.service.ensureTransport('node-1', 'generation-1');
      await vi.advanceTimersByTimeAsync(100);
      await expect(failed).resolves.toBe('RELAY_ONLY');
      expect(onTransportReady).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10);
      await connect(f);
      f.peers[0]!.connected();
      expect(onTransportReady).toHaveBeenCalledExactlyOnceWith('node-1');
    } finally {
      f.service.close();
    }
  });

  it('rediscovers after a missed Node event without retrying the retired generation', async () => {
    vi.useFakeTimers();
    const rediscover = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        void f.service.ensureTransport('node-1', 'generation-2');
      });
    const f = fixture(['first', 'replacement'], {
      probeTimeoutMs: 10,
      probeRetryDelaysMs: [25, 100],
      shouldRetryProbe: () => true,
      rediscover
    });
    try {
      const first = f.service.ensureTransport('node-1', 'generation-1');
      await vi.advanceTimersByTimeAsync(35);
      await expect(first).resolves.toBe('RELAY_ONLY');
      expect(rediscover).toHaveBeenCalledExactlyOnceWith('node-1');
      await vi.advanceTimersByTimeAsync(99);
      expect(f.sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.sent.at(-1)).toMatchObject({ nodeGeneration: 'generation-2' });
      expect(rediscover).toHaveBeenCalledTimes(2);
    } finally {
      f.service.close();
    }
  });
  it('increases the background retry delay and resets it after the probe succeeds', async () => {
    vi.useFakeTimers();
    const f = fixture([], {
      randomId: (() => {
        let next = 0;
        return () => `request-${++next}`;
      })(),
      probeTimeoutMs: 10,
      probeRetryDelaysMs: [25, 100],
      shouldRetryProbe: () => true
    });
    const prepares = () =>
      f.sent.filter((value) => (value as { type?: string }).type === 'direct.prepare');
    try {
      const pending = f.service.ensureTransport('node-1', 'generation-1');
      await vi.advanceTimersByTimeAsync(10);
      await expect(pending).resolves.toBe('RELAY_ONLY');
      await vi.advanceTimersByTimeAsync(25);
      expect(prepares()).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(10);
      expect(prepares()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(99);
      expect(prepares()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(prepares()).toHaveLength(3);

      prepareTransport(f, 'request-3');
      const peer = f.peers[0]!;
      peer.connected();
      f.service.handle({ type: 'direct.opened', directSessionId: 'transport-session', offset: 0 });
      expect(f.service.result('node-1', 'generation-1')).toBe('DIRECT_AVAILABLE');
      peer.channels[0]!.close();
      await vi.advanceTimersByTimeAsync(24);
      expect(prepares()).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(prepares()).toHaveLength(4);
    } finally {
      f.service.releaseTransport('node-1');
      f.service.close();
    }
  });

  it('defers transport release until the active transfer finishes', async () => {
    const f = fixture(['transport-request', 'upload-request']);
    await connect(f);
    const upload = f.service.upload({
      nodeId: 'node-1',
      nodeGeneration: 'generation-1',
      file: new File(['x'], 'x.txt'),
      descriptor: {
        direction: 'UPLOAD',
        uploadId: '54b92a04-ee89-4393-8bc9-ccc6d132b9b0',
        sha256: '0'.repeat(64),
        resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'x.txt' },
        fileName: 'x.txt',
        size: 1
      }
    });
    f.service.handle({
      type: 'direct.prepared',
      requestId: 'upload-request',
      directSessionId: 'upload-session',
      transportSessionId: 'transport-session',
      nodeId: 'node-1',
      nodeGeneration: 'generation-1',
      purpose: 'TRANSFER',
      grant: 'g'.repeat(32),
      expiresAt: Date.now() + 60_000
    });
    const channel = f.peers[0]!.channels[0]!;
    await openUploadStream(channel, 0);

    f.service.releaseTransport('node-1');
    expect(f.peers[0]!.connectionState).toBe('connected');
    expect(f.service.transportNodeIds()).toEqual(['node-1']);

    completeUploadStream(channel, 1);
    f.service.handle({ type: 'direct.complete', directSessionId: 'upload-session', size: 1 });
    await expect(upload).resolves.toBeUndefined();
    expect(f.peers[0]!.connectionState).toBe('closed');
    expect(f.service.transportNodeIds()).toEqual([]);
  });

  it('does not send a prepare for an already cancelled upload', async () => {
    const f = fixture(['transport-request', 'upload-request']);
    await connect(f);
    try {
      const sent = f.sent.length;
      await expect(
        f.service.upload({
          nodeId: 'node-1',
          nodeGeneration: 'generation-1',
          file: new File(['x'], 'x.txt'),
          signal: AbortSignal.abort(),
          descriptor: {
            direction: 'UPLOAD',
            uploadId: '54b92a04-ee89-4393-8bc9-ccc6d132b9b0',
            sha256: '0'.repeat(64),
            resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'x.txt' },
            fileName: 'x.txt',
            size: 1
          }
        })
      ).rejects.toThrow('DIRECT_TRANSFER_CANCELLED');
      expect(f.sent).toHaveLength(sent);
      expect(f.peers[0]!.channels).toHaveLength(1);
    } finally {
      f.service.close();
    }
  });

  it('invalidates a transport retained by a Terminal reference after expiry', async () => {
    const f = fixture(['transport-request']);
    await connect(f);
    const terminal = f.service.acquireTerminalTransport('node-1', 'generation-1')!;
    f.service.releaseTransport('node-1');
    expect(f.peers[0]!.connectionState).toBe('connected');
    expect(f.service.transportNodeIds()).toEqual(['node-1']);

    f.service.invalidateNode('node-1');
    expect(f.peers[0]!.connectionState).toBe('closed');
    expect(f.service.transportNodeIds()).toEqual([]);
    expect(f.service.acquireTerminalTransport('node-1', 'generation-1')).toBeUndefined();
    terminal.release();
    f.service.close();
  });

  it('resumes an upload from the Node-provided contiguous offset', async () => {
    const f = fixture(['transport-request', 'upload-request']);
    await connect(f);
    const upload = f.service.upload({
      nodeId: 'node-1',
      nodeGeneration: 'generation-1',
      file: new File(['original'], 'x.txt'),
      descriptor: {
        direction: 'UPLOAD',
        uploadId: '54b92a04-ee89-4393-8bc9-ccc6d132b9b0',
        sha256: '0'.repeat(64),
        resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'x.txt' },
        fileName: 'x.txt',
        size: 8
      }
    });
    f.service.handle({
      type: 'direct.prepared',
      requestId: 'upload-request',
      directSessionId: 'upload-session',
      transportSessionId: 'transport-session',
      nodeId: 'node-1',
      nodeGeneration: 'generation-1',
      purpose: 'TRANSFER',
      grant: 'g'.repeat(32),
      expiresAt: Date.now() + 60_000
    });
    const channel = f.peers[0]!.channels[0]!;
    await openUploadStream(channel, 3);
    expect(channel.sent.map(decodeNodeStreamFrame)).toContainEqual({
      type: 'DATA',
      streamId: 1,
      bytes: new TextEncoder().encode('ginal')
    });
    completeUploadStream(channel, 8);
    f.service.handle({ type: 'direct.complete', directSessionId: 'upload-session', size: 8 });
    await expect(upload).resolves.toBeUndefined();
  });

  it('keeps a deferred transport when the Node becomes active again', async () => {
    const f = fixture(['transport-request', 'upload-request']);
    await connect(f);
    const upload = f.service.upload({
      nodeId: 'node-1',
      nodeGeneration: 'generation-1',
      file: new File(['x'], 'x.txt'),
      descriptor: {
        direction: 'UPLOAD',
        uploadId: '54b92a04-ee89-4393-8bc9-ccc6d132b9b0',
        sha256: '0'.repeat(64),
        resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'x.txt' },
        fileName: 'x.txt',
        size: 1
      }
    });
    f.service.handle({
      type: 'direct.prepared',
      requestId: 'upload-request',
      directSessionId: 'upload-session',
      transportSessionId: 'transport-session',
      nodeId: 'node-1',
      nodeGeneration: 'generation-1',
      purpose: 'TRANSFER',
      grant: 'g'.repeat(32),
      expiresAt: Date.now() + 60_000
    });
    const channel = f.peers[0]!.channels[0]!;
    await openUploadStream(channel, 0);

    f.service.releaseTransport('node-1');
    await expect(f.service.ensureTransport('node-1', 'generation-1')).resolves.toBe(
      'DIRECT_AVAILABLE'
    );
    completeUploadStream(channel, 1);
    f.service.handle({ type: 'direct.complete', directSessionId: 'upload-session', size: 1 });

    await expect(upload).resolves.toBeUndefined();
    expect(f.peers[0]!.connectionState).toBe('connected');
    f.service.close();
  });

  it('closes a failed handshake and waits for the owner to request another', async () => {
    vi.useFakeTimers();
    const f = fixture(['transport-request-1', 'transport-request-2'], {
      probeTimeoutMs: 100
    });
    const pending = f.service.ensureTransport('node-1', 'generation-1');
    f.service.handle({
      type: 'direct.prepared',
      requestId: 'transport-request-1',
      directSessionId: 'transport-session-1',
      nodeId: 'node-1',
      nodeGeneration: 'generation-1',
      purpose: 'TRANSPORT',
      expiresAt: Date.now() + 60_000
    });

    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).resolves.toBe('RELAY_ONLY');
    expect(f.sent.filter((m) => (m as { type: string }).type === 'direct.prepare')).toHaveLength(1);
    const next = f.service.ensureTransport('node-1', 'generation-1');
    expect(
      f.sent.filter((value) => (value as { type?: string }).type === 'direct.prepare')
    ).toEqual([
      expect.objectContaining({ requestId: 'transport-request-1' }),
      expect.objectContaining({ requestId: 'transport-request-2' })
    ]);
    expect(f.peers[0]?.connectionState).toBe('closed');

    await vi.advanceTimersByTimeAsync(100);
    await expect(next).resolves.toBe('RELAY_ONLY');
    f.service.close();
  });

  it('lets the logical connection select Relay on Workspace OPEN timeout only', async () => {
    vi.useFakeTimers();
    const f = fixture(['transport-request', 'download']);
    try {
      await connect(f);
      const pending = f.service.openFileStream(
        'node-1',
        'generation-1',
        {
          direction: 'DOWNLOAD',
          resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace', path: 'file' },
          fileName: 'file',
          size: 1,
          revision: 'revision'
        },
        new AbortController().signal
      );
      const declined = expect(pending).resolves.toBeUndefined();
      f.service.handle({
        type: 'direct.prepared',
        requestId: 'download',
        directSessionId: 'download-session',
        transportSessionId: 'transport-session',
        nodeId: 'node-1',
        nodeGeneration: 'generation-1',
        purpose: 'TRANSFER',
        grant: 'g'.repeat(32),
        expiresAt: Date.now() + 60000
      });
      await vi.advanceTimersByTimeAsync(3000);
      await declined;
      expect(
        f.peers[0]!.channels[0]!.sent.map(decodeNodeStreamFrame).map((frame) => frame.type)
      ).toEqual(['OPEN']);
      expect(f.service.isConnected('node-1', 'generation-1')).toBe(false);
    } finally {
      f.service.close();
    }
  });
  it('opens independent upload streams over one carrier', async () => {
    const f = fixture(['transport-request', 'upload-request-1', 'upload-request-2']);
    await connect(f);
    for (const [index, requestId] of ['upload-request-1', 'upload-request-2'].entries()) {
      const directSessionId = `upload-session-${index + 1}`;
      const upload = f.service.upload({
        nodeId: 'node-1',
        nodeGeneration: 'generation-1',
        file: new File(['x'], 'x.txt'),
        descriptor: {
          direction: 'UPLOAD',
          uploadId: '54b92a04-ee89-4393-8bc9-ccc6d132b9b0',
          sha256: '0'.repeat(64),
          resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: `x-${index}.txt` },
          fileName: 'x.txt',
          size: 1
        }
      });
      f.service.handle({
        type: 'direct.prepared',
        requestId,
        directSessionId,
        transportSessionId: 'transport-session',
        nodeId: 'node-1',
        nodeGeneration: 'generation-1',
        purpose: 'TRANSFER',
        grant: 'g'.repeat(32),
        expiresAt: Date.now() + 60_000
      });
      const channel = f.peers[0]!.channels[0]!;
      await openUploadStream(channel, 0, index + 1);
      completeUploadStream(channel, 1, index + 1);
      f.service.handle({
        type: 'direct.complete',
        directSessionId,
        size: 1
      });
      await expect(upload).resolves.toBeUndefined();
    }
    expect(f.peers).toHaveLength(1);
    expect(f.peers[0]!.channels).toHaveLength(1);
    expect(f.peers[0]!.connectionState).toBe('connected');
    f.service.close();
  });

  it.each([true, false])(
    'validates a Range download without closing its carrier (complete: %s)',
    async (complete) => {
      const sink = {
        write: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined)
      };
      const f = fixture(['transport-request', 'download-request']);
      await connect(f);
      const download = f.service.download({
        nodeId: 'node-1',
        nodeGeneration: 'generation-1',
        sink,
        descriptor: {
          direction: 'DOWNLOAD',
          resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'large.bin' },
          fileName: 'large.bin',
          revision: 'revision-1',
          size: 10,
          range: { offset: 4, length: 3 }
        }
      });
      const rejected = complete
        ? undefined
        : expect(download).rejects.toThrow('DIRECT_INTEGRITY_FAILED');
      f.service.handle({
        type: 'direct.prepared',
        requestId: 'download-request',
        directSessionId: 'download-session',
        transportSessionId: 'transport-session',
        nodeId: 'node-1',
        nodeGeneration: 'generation-1',
        purpose: 'TRANSFER',
        grant: 'g'.repeat(32),
        expiresAt: Date.now() + 60_000
      });
      const channel = f.peers[0]!.channels[0]!;
      expect(f.peers[0]!.channels).toHaveLength(1);
      const open = decodeNodeStreamFrame(channel.sent[0]);
      expect(open).toEqual({
        type: 'OPEN',
        streamId: 1,
        kind: 'file-download',
        grant: 'g'.repeat(32)
      });
      channel.receive(encodeNodeStreamFrame({ type: 'OPENED', streamId: 1 }).buffer);
      channel.receive(
        encodeNodeStreamFrame({
          type: 'DATA',
          streamId: 1,
          bytes: complete ? Uint8Array.of(1, 2, 3) : Uint8Array.of(1, 2)
        }).buffer
      );
      channel.receive(encodeNodeStreamFrame({ type: 'FIN', streamId: 1 }).buffer);
      if (!complete) {
        await rejected;
        expect(sink.close).not.toHaveBeenCalled();
        expect(sink.abort).toHaveBeenCalledOnce();
        expect(channel.sent.map(decodeNodeStreamFrame)).toContainEqual({
          type: 'RESET',
          streamId: 1,
          code: 'NODE_STREAM_CANCELLED'
        });
        expect(channel.readyState).toBe('open');
        f.service.close();
        return;
      }
      await vi.waitFor(() =>
        expect(channel.sent.map(decodeNodeStreamFrame)).toContainEqual({ type: 'FIN', streamId: 1 })
      );
      expect(sink.write).toHaveBeenCalledWith(Uint8Array.of(1, 2, 3));
      expect(sink.close).toHaveBeenCalledOnce();
      f.service.handle({
        type: 'direct.complete',
        directSessionId: 'download-session',
        size: 3
      });
      await expect(download).resolves.toBeUndefined();
      expect(f.peers[0]!.connectionState).toBe('connected');
      f.service.close();
    }
  );

  it.each(['prepare', 'open'] as const)(
    'only allows switching to Relay before OPEN (failure at %s)',
    async (stage) => {
      const f = fixture(['transport-request', 'download-request']);
      await connect(f);
      try {
        const opened = f.service.openFileStream(
          'node-1',
          'generation-1',
          {
            direction: 'DOWNLOAD',
            resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'large.bin' },
            fileName: 'large.bin',
            revision: 'revision-1',
            size: 1
          },
          new AbortController().signal
        );
        const channel = f.peers[0]!.channels[0]!;
        if (stage === 'prepare') {
          f.service.handle({
            type: 'direct.error',
            requestId: 'download-request',
            code: 'DIRECT_TRANSFER_UNAVAILABLE',
            message: 'The direct transport cannot admit this file operation.'
          });
          await expect(opened).resolves.toBeUndefined();
          expect(channel.sent).toEqual([]);
        } else {
          f.service.handle({
            type: 'direct.prepared',
            requestId: 'download-request',
            directSessionId: 'download-session',
            transportSessionId: 'transport-session',
            nodeId: 'node-1',
            nodeGeneration: 'generation-1',
            purpose: 'TRANSFER',
            grant: 'g'.repeat(32),
            expiresAt: Date.now() + 60_000
          });
          expect(decodeNodeStreamFrame(channel.sent[0])).toMatchObject({
            type: 'OPEN',
            streamId: 1,
            kind: 'file-download'
          });
          channel.receive(
            encodeNodeStreamFrame({ type: 'RESET', streamId: 1, code: 'RESOURCE_DENIED' }).buffer
          );
          await expect(opened).rejects.toThrow('RESOURCE_DENIED');
        }
        expect(channel.readyState).toBe('open');
      } finally {
        f.service.close();
      }
    }
  );

  it('closes all transports when the page control connection is invalidated', async () => {
    const f = fixture(['transport-request']);
    await connect(f);
    f.service.invalidateControlConnection();
    expect(f.peers[0]!.connectionState).toBe('closed');
    expect(f.service.result('node-1', 'generation-1')).toBe('STALE');
  });

  it('uses one metadata read and binds the requested Range to the direct transfer', async () => {
    const identity = { size: 8, revision: 'revision-1' };
    const range = { offset: 2, length: 3 };
    const metadata = vi.fn().mockResolvedValue(identity);
    const direct = {
      download: vi.fn(
        async (input: { readonly sink: { write(bytes: Uint8Array): Promise<void> } }) => {
          await input.sink.write(new Uint8Array([2, 3]));
          await input.sink.write(new Uint8Array([4]));
        }
      )
    } as unknown as ReturnType<typeof createWorkspaceDirectTransferService>;

    await expect(
      readWorkspaceDirectFileRange({
        direct,
        nodeId: 'node-1',
        nodeGeneration: 'generation-1',
        resource: {
          kind: 'WORKSPACE_FILE',
          workspaceId: 'workspace-1',
          path: 'payload.bin'
        },
        fileName: 'payload.bin',
        offset: 2,
        length: 3,
        metadata
      })
    ).resolves.toEqual({
      ...identity,
      offset: 2,
      bytes: new Uint8Array([2, 3, 4]),
      nextOffset: 5
    });
    expect(metadata).toHaveBeenCalledOnce();
    expect(metadata).toHaveBeenCalledWith();
    expect(direct.download).toHaveBeenCalledWith(
      expect.objectContaining({
        descriptor: expect.objectContaining({ range })
      })
    );
  });

  it('uses the transferred complete file bytes as the editor revision, not the transfer revision', async () => {
    const bytes = new TextEncoder().encode('first\r\nsecond\r\n');
    const metadata = vi.fn().mockResolvedValue({ size: bytes.length, revision: 'transport-token' });
    const direct = {
      download: vi.fn(
        async (input: { readonly sink: { write(bytes: Uint8Array): Promise<void> } }) => {
          await input.sink.write(bytes);
        }
      )
    } as unknown as ReturnType<typeof createWorkspaceDirectTransferService>;
    const file = await readWorkspaceDirectFileRange({
      direct,
      nodeId: 'node-1',
      nodeGeneration: 'generation-1',
      resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'editable.txt' },
      fileName: 'editable.txt',
      offset: 0,
      length: bytes.length,
      metadata
    });
    expect(file.revision).toBe('transport-token');
    expect(await directFileContentRevision(file)).toBe(
      createHash('sha256').update(bytes).digest('hex')
    );
    expect(await directFileContentRevision({ ...file, nextOffset: 1 })).toBeUndefined();
    expect(await directFileContentRevision({ ...file, offset: 1 })).toBeUndefined();
    expect(await directFileContentRevision({ ...file, size: file.size + 1 })).toBeUndefined();
    expect(
      await directFileContentRevision({
        ...file,
        size: 0,
        bytes: new Uint8Array(),
        nextOffset: null
      })
    ).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('removes a temporary OPFS entry even when creating its object URL fails', async () => {
    const removeEntry = vi.fn(async () => undefined);
    const writable = {
      write: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined)
    };
    const held = stubPreviewStorage(
      writable,
      async () => {
        throw new Error('OPFS_READ_FAILED');
      },
      removeEntry
    );

    const target = await createWorkspaceDirectObjectUrlSink('payload.bin');
    await target.sink.close();
    await expect(target.objectUrl()).rejects.toThrow('OPFS_READ_FAILED');
    expect(removeEntry).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(held.size).toBe(0));
  });

  it('keeps the OPFS entry until its object URL is revoked', async () => {
    const removeEntry = vi.fn(async () => undefined);
    const writable = {
      write: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined)
    };
    const held = stubPreviewStorage(
      writable,
      async () => new File(['image'], 'logo.png'),
      removeEntry
    );
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:logo');
    const revokeObjectUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const target = await createWorkspaceDirectObjectUrlSink('logo.png');
    await target.sink.close();
    await expect(target.objectUrl()).resolves.toBe('blob:logo');
    await expect(target.objectUrl()).resolves.toBe('blob:logo');
    expect(createObjectUrl).toHaveBeenCalledOnce();
    expect(removeEntry).not.toHaveBeenCalled();
    expect(held.size).toBe(1);

    revokeWorkspaceDirectObjectUrl('blob:logo');
    await vi.waitFor(() => expect(removeEntry).toHaveBeenCalledOnce());
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:logo');
    await vi.waitFor(() => expect(held.size).toBe(0));
  });

  it('reclaims abandoned previews but skips files owned by another page', async () => {
    const remove = vi.fn(async () => undefined);
    const writable = {
      write: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      abort: vi.fn(async () => {})
    };
    const held = stubPreviewStorage(writable, async () => new File([], 'x'), remove, [
      'orphan',
      'live'
    ]);
    held.add('mar-direct-preview:live');
    const target = await createWorkspaceDirectObjectUrlSink('next');
    expect(remove.mock.calls).toEqual([['orphan']]);
    await target.sink.abort();
    await vi.waitFor(() => expect(held).toEqual(new Set(['mar-direct-preview:live'])));
    await expect(target.objectUrl()).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('releases ownership and the entry when closing the writer fails', async () => {
    const remove = vi.fn(async () => undefined);
    const held = stubPreviewStorage(
      {
        close: async () => {
          throw new Error('write failed');
        }
      },
      async () => new File([], 'x'),
      remove
    );
    const target = await createWorkspaceDirectObjectUrlSink('x');
    await expect(target.sink.close()).rejects.toThrow('write failed');
    await vi.waitFor(() => expect(held.size).toBe(0));
    expect(remove).toHaveBeenCalledOnce();
  });
});

describe('Workspace direct download stream', () => {
  it('starts the browser download on the first chunk and honors Service Worker backpressure', async () => {
    const received: unknown[] = [];
    const click = vi.fn();
    const append = vi.fn();
    const remove = vi.fn();
    const worker = {
      postMessage: vi.fn((_value: unknown, ports: readonly MessagePort[]) => {
        const port = ports[0]!;
        port.onmessage = (event) => {
          received.push(event.data);
          if ((event.data as { readonly type?: unknown }).type === 'close')
            port.postMessage({ type: 'finished' });
        };
        port.postMessage({ type: 'created' });
        setTimeout(() => port.postMessage({ type: 'pull' }), 0);
      })
    };
    vi.stubGlobal('navigator', {
      serviceWorker: {
        controller: worker
      }
    });
    vi.stubGlobal('document', {
      body: { append },
      createElement: (tag: string) =>
        tag === 'iframe'
          ? { name: '', style: {}, remove: vi.fn() }
          : {
              href: '',
              target: '',
              style: {},
              click,
              remove
            }
    });

    const stream = await createWorkspaceDirectDownloadStream(
      'large.bin',
      3,
      async () => worker as unknown as ServiceWorker
    );
    await stream.sink.write(new Uint8Array([1, 2, 3]));
    await stream.sink.close();
    await vi.waitFor(() =>
      expect(received).toEqual([
        { type: 'chunk', bytes: expect.any(ArrayBuffer) },
        { type: 'close' }
      ])
    );
    expect(new Uint8Array((received[0] as { bytes: ArrayBuffer }).bytes)).toEqual(
      new Uint8Array([1, 2, 3])
    );
    expect(click).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledOnce();
  });

  it.each(['write', 'close'] as const)(
    'settles a blocked %s when the sink is aborted',
    async (phase) => {
      let port: MessagePort | undefined;
      const worker = {
        postMessage(_value: unknown, ports: MessagePort[]) {
          port = ports[0]!;
          port.postMessage({ type: 'created' });
        }
      };
      vi.stubGlobal('document', {
        body: { append: vi.fn() },
        createElement: () => ({ style: {}, click: vi.fn(), remove: vi.fn() })
      });
      const stream = await createWorkspaceDirectDownloadStream(
        'current.bin',
        phase === 'write' ? 1 : 0,
        async () => worker as unknown as ServiceWorker
      );
      try {
        const result = (
          phase === 'write' ? stream.sink.write(new Uint8Array([1])) : stream.sink.close()
        ).catch((error) => error);
        await stream.sink.abort();
        expect(stream.signal.aborted).toBe(true);
        expect(await result).toMatchObject({ name: 'AbortError' });
      } finally {
        port?.close();
      }
    }
  );

  it('aborts the direct transfer when the browser cancels the download', async () => {
    let workerPort: MessagePort | undefined;
    const worker = {
      postMessage: vi.fn((_value: unknown, ports: readonly MessagePort[]) => {
        workerPort = ports[0]!;
        workerPort.postMessage({ type: 'created' });
      })
    };
    vi.stubGlobal('navigator', {
      serviceWorker: {
        controller: worker
      }
    });
    vi.stubGlobal('document', {
      body: { append: vi.fn() },
      createElement: (tag: string) =>
        tag === 'iframe'
          ? { name: '', style: {}, remove: vi.fn() }
          : { href: '', target: '', style: {}, click: vi.fn(), remove: vi.fn() }
    });

    const stream = await createWorkspaceDirectDownloadStream(
      'cancel.bin',
      3,
      async () => worker as unknown as ServiceWorker
    );
    const write = stream.sink.write(new Uint8Array([1, 2, 3]));
    workerPort!.postMessage({
      type: 'cancel',
      reason: 'DIRECT_DOWNLOAD_CANCELLED'
    });
    await expect(write).rejects.toMatchObject({ name: 'AbortError' });
    expect(stream.signal.aborted).toBe(true);
    expect(stream.cancelled()).toBe(true);
  });
});

describe('Workspace direct transport network description', () => {
  it('classifies a public IPv6 UDP pair without exposing either address', () => {
    const stats = new Map<string, unknown>([
      ['transport', { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' }],
      [
        'pair',
        {
          id: 'pair',
          type: 'candidate-pair',
          localCandidateId: 'local',
          remoteCandidateId: 'remote'
        }
      ],
      [
        'local',
        {
          id: 'local',
          type: 'local-candidate',
          address: '2001:db8::1',
          protocol: 'udp',
          networkType: 'wifi'
        }
      ],
      [
        'remote',
        {
          id: 'remote',
          type: 'remote-candidate',
          address: '240e:37d::1',
          protocol: 'udp'
        }
      ]
    ]);

    expect(classifySelectedCandidatePair(stats as unknown as RTCStatsReport)).toEqual({
      scope: 'PUBLIC',
      ipVersion: 'IPV6',
      protocol: 'UDP',
      interfaceType: 'WIFI'
    });
    expect(
      JSON.stringify(classifySelectedCandidatePair(stats as unknown as RTCStatsReport))
    ).not.toMatch(/2001:|240e:/u);
  });

  it('recognizes benchmarking addresses and VPN interfaces as VPN/TUN', () => {
    const stats = new Map<string, unknown>([
      [
        'pair',
        {
          id: 'pair',
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          localCandidateId: 'local',
          remoteCandidateId: 'remote'
        }
      ],
      [
        'local',
        {
          id: 'local',
          address: '198.18.0.1',
          protocol: 'udp',
          networkType: 'vpn'
        }
      ],
      ['remote', { id: 'remote', address: '198.19.1.2', protocol: 'udp' }]
    ]);

    expect(classifySelectedCandidatePair(stats as unknown as RTCStatsReport)).toEqual({
      scope: 'VPN_TUN',
      ipVersion: 'IPV4',
      protocol: 'UDP',
      interfaceType: 'VPN'
    });
  });

  it('recognizes a local Node from the remote loopback candidate when local IP is hidden', () => {
    const stats = new Map<string, unknown>([
      [
        'pair',
        {
          id: 'pair',
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          localCandidateId: 'local',
          remoteCandidateId: 'remote'
        }
      ],
      [
        'local',
        {
          id: 'local',
          type: 'local-candidate',
          address: '',
          protocol: 'udp',
          networkType: 'vpn'
        }
      ],
      [
        'remote',
        {
          id: 'remote',
          type: 'remote-candidate',
          address: '127.0.0.1',
          protocol: 'udp'
        }
      ]
    ]);

    expect(classifySelectedCandidatePair(stats as unknown as RTCStatsReport)).toEqual({
      scope: 'LOOPBACK',
      ipVersion: 'IPV4',
      protocol: 'UDP',
      interfaceType: 'LOOPBACK'
    });
  });
});
