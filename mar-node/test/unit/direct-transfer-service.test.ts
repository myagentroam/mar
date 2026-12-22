import { describe, expect, it, vi } from 'vitest';
import { signDirectFileTicket } from '@myagentroam/protocol/direct-file-ticket';
import type { DirectFileOpen } from '@myagentroam/protocol';
import { encodeUploadOffset } from '@myagentroam/protocol/file-upload-stream';
import { NODE_STREAM_CHANNEL_LABEL } from '@myagentroam/protocol/node-stream-path';
import {
  decodeNodeStreamFrame,
  encodeNodeStreamFrame,
  type NodeStreamFrame
} from '@myagentroam/protocol/node-stream-wire';
import { RTCPeerConnection as NodeRTCPeerConnection } from 'node-datachannel/polyfill';
import {
  DirectTransferService,
  loopbackHostCandidate,
  type DirectTransferServiceOptions
} from '../../src/connection/direct-transfer-service.js';
import { createSocket } from 'node:dgram';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NodeWorkspace } from '../../src/database.js';
import { WorkspaceUploadService } from '../../src/workspace/workspace-upload-service.js';

const browserFingerprint = `sha-256 ${'AA:'.repeat(31)}AA`;
const nodeFingerprint = `sha-256 ${'BB:'.repeat(31)}BB`;
const fileTicketKey = Buffer.alloc(32, 7).toString('base64url');
const otherFileTicketKey = Buffer.alloc(32, 9).toString('base64url');
const fileTicketExpiresAt = 10_000;
const transferExpiresAt = 900;
class FakeDataChannel extends EventTarget {
  label = 'mar-file-transfer';
  binaryType: BinaryType = 'arraybuffer';
  readonly ordered = true;
  readonly maxRetransmits = null;
  readonly maxPacketLifeTime = null;
  readyState = 'open' as RTCDataChannelState;
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  readonly sent: unknown[] = [];
  send(value: unknown): void {
    this.sent.push(value);
  }
  open(): void {
    this.readyState = 'open';
    this.dispatchEvent(new Event('open'));
  }
  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.();
    this.dispatchEvent(new Event('close'));
  }
  receive(data: unknown): void {
    const event = new MessageEvent('message', { data });
    this.onmessage?.(event);
    this.dispatchEvent(event);
  }
}

class FakePeerConnection extends EventTarget {
  sctp = { maxMessageSize: 16_384 };
  localDescription: RTCSessionDescription | null = null;
  remoteDescription: RTCSessionDescription | null = null;
  connectionState = 'new' as RTCPeerConnectionState;
  onicecandidate: RTCPeerConnection['onicecandidate'] = null;
  ondatachannel: RTCPeerConnection['ondatachannel'] = null;
  onconnectionstatechange: RTCPeerConnection['onconnectionstatechange'] = null;
  readonly channels: FakeDataChannel[] = [];
  createDataChannel(label: string): RTCDataChannel {
    const channel = new FakeDataChannel();
    channel.label = label;
    this.channels.push(channel);
    return channel as unknown as RTCDataChannel;
  }
  constructor(public answerSdp = `v=0\r\na=fingerprint:${nodeFingerprint}\r\n`) {
    super();
  }
  async setRemoteDescription(value: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = value as RTCSessionDescription;
  }
  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: this.answerSdp };
  }
  async setLocalDescription(value: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = value as RTCSessionDescription;
  }
  async addIceCandidate(): Promise<void> {}
  close(): void {
    this.connectionState = 'closed';
  }
  attach(channel: FakeDataChannel): void {
    this.ondatachannel?.call(
      this as unknown as RTCPeerConnection,
      { channel: channel as unknown as RTCDataChannel } as RTCDataChannelEvent
    );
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
  emitCandidate(candidate: string): void {
    this.onicecandidate?.call(
      this as unknown as RTCPeerConnection,
      {
        candidate: { candidate, toJSON: () => ({ candidate }) }
      } as unknown as RTCPeerConnectionIceEvent
    );
  }
}

async function createFixture(overrides: Partial<DirectTransferServiceOptions> = {}) {
  const peer = new FakePeerConnection();
  const events: unknown[] = [];
  let now = 100;
  const service = await DirectTransferService.create({
    nodeGeneration: () => 'generation-1',
    send: (_type, event) => events.push(event),
    now: () => now,
    leaseGraceMs: 100,
    leaseCheckMs: 5,
    createPeerConnection: () => peer as unknown as NodeRTCPeerConnection,
    ...overrides
  });
  return { service, peer, events, setNow: (value: number) => (now = value) };
}

function prepareCommand(id: string) {
  return {
    type: 'direct.prepare',
    directSessionId: id,
    workbenchConnectionId: `connection-${id}`,
    nodeGeneration: 'generation-1',
    purpose: 'TRANSPORT',
    expiresAt: Date.now() + 60_000,
    fileTicketKey,
    userAuthorization: {}
  };
}

async function prepareTransport(f: Awaited<ReturnType<typeof createFixture>>) {
  expect(
    f.service.handle({
      type: 'direct.prepare',
      directSessionId: 'transport-0001',
      workbenchConnectionId: 'connection-0001',
      nodeGeneration: 'generation-1',
      purpose: 'TRANSPORT',
      expiresAt: 1_000,
      fileTicketKey,
      userAuthorization: {}
    })
  ).toBe(true);
  f.service.handle({
    type: 'direct.signal',
    directSessionId: 'transport-0001',
    signal: {
      kind: 'OFFER',
      sdp: `v=0\r\na=fingerprint:${browserFingerprint}\r\n`,
      fingerprint: browserFingerprint
    }
  });
  await vi.waitFor(() =>
    expect(f.events).toContainEqual(
      expect.objectContaining({
        type: 'direct.signal',
        signal: expect.objectContaining({ kind: 'ANSWER' })
      })
    )
  );
}

async function connectTransport(f: Awaited<ReturnType<typeof createFixture>>) {
  await prepareTransport(f);
  f.peer.connected();
}

/** Issues the same ticket the Server hands to the Web client; the Node never sees a prepare. */
function issueFileTicket(
  transfer: DirectFileOpen['transfer'],
  id = 'transfer-0001',
  expiresAt = transferExpiresAt,
  kind: 'file-upload' | 'file-download' = transfer.direction === 'UPLOAD'
    ? 'file-upload'
    : 'file-download',
  key = fileTicketKey,
  ticketExpiresAt = fileTicketExpiresAt
): string {
  const ticket = signDirectFileTicket(key, kind, ticketExpiresAt, {
    directSessionId: id,
    transfer,
    expiresAt
  });
  if (ticket === undefined) throw new Error('Expected a signed direct file ticket');
  return ticket;
}

function uploadDescriptor(path = 'x'): DirectFileOpen['transfer'] {
  return {
    direction: 'UPLOAD',
    uploadId: randomUUID(),
    sha256: '0'.repeat(64),
    resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path },
    fileName: 'x',
    size: 1
  };
}

function openUploadCarrier(f: Awaited<ReturnType<typeof createFixture>>): FakeDataChannel {
  const channel = new FakeDataChannel();
  channel.label = NODE_STREAM_CHANNEL_LABEL;
  f.peer.attach(channel);
  return channel;
}

function sendUploadFrame(channel: FakeDataChannel, frame: NodeStreamFrame): void {
  channel.receive(encodeNodeStreamFrame(frame).buffer);
}

function sendFileOpen(
  channel: FakeDataChannel,
  kind: 'file-upload' | 'file-download',
  grant: string,
  streamId = 1
): void {
  sendUploadFrame(channel, { type: 'OPEN', streamId, kind, grant });
}

function uploadOffsetFrame(offset: number, streamId = 1): NodeStreamFrame {
  return { type: 'DATA', streamId, bytes: encodeUploadOffset(offset) };
}

function expectUploadOffset(channel: FakeDataChannel, offset: number, streamId = 1): void {
  expect(channel.sent.map(decodeNodeStreamFrame)).toContainEqual(
    uploadOffsetFrame(offset, streamId)
  );
}

function uploadState(service: WorkspaceUploadService) {
  return service as unknown as {
    uploads: Map<
      string,
      import('../../src/workspace/workspace-upload-service.js').ActiveWorkspaceUpload
    >;
    composerAttachments: Map<
      string,
      import('../../src/workspace/workspace-upload-service.js').CompletedComposerAttachment
    >;
  };
}

describe('Node direct transfer service', () => {
  it.each(['peer before channel opens', 'channel opens before peer', 'channel already open'])(
    'announces readiness after the shared stream receiver is ready: %s',
    async (order) => {
      const connected = { type: 'direct.connected', directSessionId: 'transport-0001' };
      const channel = new FakeDataChannel();
      channel.label = NODE_STREAM_CHANNEL_LABEL;
      const listen = vi.spyOn(channel, 'addEventListener');
      const events: unknown[] = [];
      const ready = vi.fn();
      const f = await createFixture({
        send: (_type, event) => {
          events.push(event);
          if (event.type === 'direct.connected')
            ready(
              event,
              listen.mock.calls.some(([name]) => name === 'message')
            );
        }
      });
      try {
        await prepareTransport({ ...f, events });
        if (order === 'channel opens before peer') {
          channel.readyState = 'connecting';
          f.peer.attach(channel);
          channel.open();
          expect(ready).not.toHaveBeenCalled();
          f.peer.connected();
        } else {
          f.peer.connected();
          expect(ready).not.toHaveBeenCalled();
          if (order === 'peer before channel opens') channel.readyState = 'connecting';
          f.peer.attach(channel);
          if (order === 'peer before channel opens') {
            expect(ready).not.toHaveBeenCalled();
            channel.open();
          }
        }
        expect(ready.mock.calls).toEqual([[connected, true]]);
      } finally {
        f.service.dispose();
      }
    }
  );

  it('rejects channels outside the common wire immediately, including late arrivals', async () => {
    const f = await createFixture();
    try {
      await connectTransport(f);
      const bootstrap = new FakeDataChannel();
      bootstrap.label = 'unsupported-channel';
      const closeBootstrap = vi.spyOn(bootstrap, 'close');
      const closePeer = vi.spyOn(f.peer, 'close');
      f.peer.attach(bootstrap);

      expect(closeBootstrap).toHaveBeenCalledOnce();
      expect(f.events).not.toContainEqual({
        type: 'direct.connected',
        directSessionId: 'transport-0001'
      });
      f.service.close();
      expect(closeBootstrap.mock.invocationCallOrder[0]).toBeLessThan(
        closePeer.mock.invocationCallOrder[0]!
      );

      const late = new FakeDataChannel();
      const closeLate = vi.spyOn(late, 'close');
      f.peer.attach(late);
      expect(closeLate).toHaveBeenCalledOnce();
    } finally {
      f.service.dispose();
    }
  });

  it('releases the carrier on peer loss without a Server disconnect or DataChannel close', async () => {
    const f = await createFixture();
    try {
      await connectTransport(f);
      const channel = openUploadCarrier(f);
      expect(channel.readyState).toBe('open');
      f.peer.changeState('disconnected');
      expect(channel.readyState).toBe('closed');
      expect(f.peer.connectionState).toBe('closed');
    } finally {
      f.service.dispose();
    }
  });
  it('suspends only Remote Desktop and leaves the shared RTC transport running', async () => {
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      release = resolve;
    });
    const close = vi.fn(() => cleanup);
    const events = vi.fn(() => true);
    const f = await createFixture({
      desktop: {
        isCurrent: () => true,
        createAttachment: (_command, _stream, callbacks) => ({
          open: async () => callbacks.attached(),
          close
        }),
        emit: events
      }
    });
    try {
      await connectTransport(f);
      const prepare = {
        type: 'desktop.direct.prepare',
        attachmentId: 'attachment-1',
        transportSessionId: 'transport-0001',
        workbenchConnectionId: 'connection-0001',
        nodeGeneration: 'generation-1',
        desktopGeneration: 'desktop-1',
        topologyRevision: 1,
        mode: 'VIEW',
        grant: 'g'.repeat(32),
        browserFingerprint,
        nodeFingerprint,
        openExpiresAt: 500,
        expiresAt: 900
      };
      f.service.handleDesktop(prepare);
      f.peer.channels[0]!.receive(
        JSON.stringify({ type: 'OPEN', attachmentId: prepare.attachmentId, grant: prepare.grant })
      );
      const pending = f.service.suspendDesktop(AbortSignal.timeout(5_000));
      expect(close).toHaveBeenCalledOnce();
      expect(f.peer.connectionState).toBe('connected');
      expect(f.peer.channels[0]!.readyState).toBe('open');
      expect(f.service.resumeDesktop()).toBe(false);
      f.service.handleDesktop({ ...prepare, attachmentId: 'attachment-2' });
      expect(f.peer.channels).toHaveLength(1);
      release();
      await pending;
      expect(events).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'desktop.direct.closed', code: 'DESKTOP_UNAVAILABLE' })
      );
      expect(f.service.resumeDesktop()).toBe(true);
      f.service.handleDesktop({ ...prepare, attachmentId: 'attachment-3' });
      expect(f.peer.channels).toHaveLength(2);
      expect(f.peer.connectionState).toBe('connected');
    } finally {
      f.service.dispose();
    }
  });

  it('joins Remote native cleanup before completing transport shutdown', async () => {
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      release = resolve;
    });
    const close = vi.fn(() => cleanup);
    const desktopEvents = vi.fn(() => true);
    const f = await createFixture({
      desktop: {
        isCurrent: () => true,
        createAttachment: (_command, _stream, callbacks) => ({
          open: async () => callbacks.attached(),
          close
        }),
        emit: desktopEvents
      }
    });
    await connectTransport(f);
    const grant = 'g'.repeat(32);
    f.service.handleDesktop({
      type: 'desktop.direct.prepare',
      attachmentId: 'attachment-1',
      transportSessionId: 'transport-0001',
      workbenchConnectionId: 'connection-0001',
      nodeGeneration: 'generation-1',
      desktopGeneration: 'desktop-1',
      topologyRevision: 1,
      mode: 'VIEW',
      grant,
      browserFingerprint,
      nodeFingerprint,
      openExpiresAt: 500,
      expiresAt: 900
    });
    const channel = f.peer.channels[0]!;
    channel.receive(JSON.stringify({ type: 'OPEN', attachmentId: 'attachment-1', grant }));
    let finished = false;
    const shutdown = f.service.shutdown(AbortSignal.timeout(5_000)).then(() => {
      finished = true;
    });
    expect(close).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(finished).toBe(false);
    release();
    await shutdown;
    expect(finished).toBe(true);
    expect(desktopEvents).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'desktop.direct.closed', code: 'DESKTOP_SERVER_SHUTDOWN' })
    );
  });

  it('binds desktop channels to the authenticated transport and closes them when it ends', async () => {
    const events: unknown[] = [];
    const createAttachment = vi.fn();
    const f = await createFixture({
      desktop: {
        isCurrent: () => true,
        createAttachment,
        emit: (event) => {
          events.push(event);
          return true;
        }
      }
    });
    await connectTransport(f);
    const desktop = {
      type: 'desktop.direct.prepare',
      attachmentId: 'attachment-1',
      transportSessionId: 'transport-0001',
      workbenchConnectionId: 'connection-0001',
      nodeGeneration: 'generation-1',
      desktopGeneration: 'desktop-1',
      topologyRevision: 1,
      mode: 'VIEW',
      grant: 'g'.repeat(32),
      browserFingerprint,
      nodeFingerprint,
      openExpiresAt: 500,
      expiresAt: 900
    };
    expect(
      f.service.handleDesktop({
        ...desktop,
        attachmentId: 'attachment-2',
        nodeFingerprint: browserFingerprint
      })
    ).toBe(true);
    expect(f.peer.channels).toHaveLength(0);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'desktop.direct.closed', attachmentId: 'attachment-2' })
    );
    expect(f.service.handleDesktop(desktop)).toBe(true);
    expect(f.peer.channels).toHaveLength(1);
    expect(f.peer.channels[0]?.label).toBe('mar-desktop-attachment-1');
    expect(createAttachment).not.toHaveBeenCalled();
    f.service.handle({
      type: 'direct.cancel',
      directSessionId: 'transport-0001',
      code: 'DIRECT_CANCELLED'
    });
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'desktop.direct.closed', attachmentId: 'attachment-1' })
      )
    );
    expect(f.peer.channels[0]?.readyState).toBe('closed');
    f.service.dispose();
  });

  it('derives prioritized loopback candidates without replacing the LAN candidate', async () => {
    const source = 'candidate:1 1 UDP 2114977791 192.168.1.20 50000 typ host';
    expect(loopbackHostCandidate(source)).toBe(
      'candidate:1 1 UDP 2130706431 127.0.0.1 50000 typ host'
    );
    expect(loopbackHostCandidate(source.replace('192.168.1.20', '2001:db8::1'))).toBe(
      'candidate:1 1 UDP 2130706431 ::1 50000 typ host'
    );
    expect(loopbackHostCandidate('candidate:1 1 UDP 2114977791 host.local 50000 typ host')).toBe(
      undefined
    );

    const f = await createFixture();
    try {
      await connectTransport(f);
      f.peer.emitCandidate(source);
      expect(f.events).toContainEqual(
        expect.objectContaining({
          signal: {
            kind: 'CANDIDATE',
            candidate: expect.objectContaining({ candidate: loopbackHostCandidate(source) })
          }
        })
      );
      expect(f.events).toContainEqual(
        expect.objectContaining({
          signal: {
            kind: 'CANDIDATE',
            candidate: expect.objectContaining({ candidate: source })
          }
        })
      );
    } finally {
      f.service.dispose();
    }
  });

  it('includes loopback and LAN candidates in the answer SDP', async () => {
    const source = 'candidate:1 1 UDP 2114977791 192.168.1.20 50000 typ host';
    const f = await createFixture();
    try {
      f.peer.answerSdp = `v=0\r\na=fingerprint:${nodeFingerprint}\r\na=${source}\r\n`;
      await connectTransport(f);
      const answer = f.events.find(
        (event) =>
          typeof event === 'object' &&
          event !== null &&
          'signal' in event &&
          typeof event.signal === 'object' &&
          event.signal !== null &&
          'kind' in event.signal &&
          event.signal.kind === 'ANSWER'
      );
      expect(answer).toMatchObject({
        signal: {
          kind: 'ANSWER',
          sdp: expect.stringContaining(`a=${loopbackHostCandidate(source)}`)
        }
      });
      expect(answer).toMatchObject({
        signal: { kind: 'ANSWER', sdp: expect.stringContaining(`a=${source}`) }
      });
    } finally {
      f.service.dispose();
    }
  });

  it('drops queued upload work when its transfer has ended', async () => {
    let finishWrite!: (offset: number) => void;
    const write = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          finishWrite = resolve;
        })
    );
    const complete = vi.fn(async () => undefined);
    const cancel = vi.fn(async () => undefined);
    const f = await createFixture({
      openUpload: async () => ({ offset: 0, write, complete, cancel })
    });
    try {
      await connectTransport(f);
      const ticket = issueFileTicket({
        direction: 'UPLOAD',
        uploadId: randomUUID(),
        sha256: '0'.repeat(64),
        resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'x' },
        fileName: 'x',
        size: 1
      });
      const channel = openUploadCarrier(f);
      sendFileOpen(channel, 'file-upload', ticket);
      await vi.waitFor(() => expectUploadOffset(channel, 0));
      sendUploadFrame(channel, { type: 'DATA', streamId: 1, bytes: Uint8Array.of(1) });
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
      sendUploadFrame(channel, { type: 'FIN', streamId: 1 });
      channel.close();
      finishWrite(1);
      await new Promise((resolve) => setImmediate(resolve));
      expect(complete).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
      expect(channel.sent.map(decodeNodeStreamFrame)).not.toContainEqual(uploadOffsetFrame(1));
    } finally {
      f.service.dispose();
    }
  });

  it('cleans a late upload target after cancellation during opening', async () => {
    let finishOpen!: (target: {
      offset: number;
      write: () => Promise<number>;
      complete: () => Promise<void>;
      cancel: () => Promise<void>;
    }) => void;
    const openUpload = vi.fn(
      () =>
        new Promise<Parameters<typeof finishOpen>[0]>((resolve) => {
          finishOpen = resolve;
        })
    );
    const cancel = vi.fn(async () => undefined);
    const f = await createFixture({ openUpload });
    try {
      await connectTransport(f);
      const ticket = issueFileTicket({
        direction: 'UPLOAD',
        uploadId: randomUUID(),
        sha256: '0'.repeat(64),
        resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'x' },
        fileName: 'x',
        size: 1
      });
      const channel = openUploadCarrier(f);
      sendFileOpen(channel, 'file-upload', ticket);
      await vi.waitFor(() => expect(openUpload).toHaveBeenCalledOnce());
      f.service.handle({
        type: 'direct.cancel',
        directSessionId: 'transfer-0001',
        code: 'DIRECT_TRANSFER_CANCELLED'
      });
      finishOpen({ offset: 0, write: async () => 0, complete: async () => undefined, cancel });
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      expect(channel.readyState).toBe('open');
      expect(channel.sent.map(decodeNodeStreamFrame)).toEqual([
        { type: 'OPENED', streamId: 1 },
        { type: 'RESET', streamId: 1, code: 'DIRECT_TRANSFER_CANCELLED' }
      ]);
      expect(f.events).toContainEqual({
        type: 'direct.opened',
        directSessionId: 'transfer-0001',
        offset: 0
      });
      expect(f.events).not.toContainEqual(expect.objectContaining({ type: 'direct.complete' }));
    } finally {
      f.service.dispose();
    }
  });

  it('aborts the completion signal and reports cleanup failures when explicitly cancelled', async () => {
    let signal!: AbortSignal;
    let finish!: () => void;
    const complete = vi.fn(async (_size: number, input?: AbortSignal) => {
      signal = input!;
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    const f = await createFixture({
      openUpload: async () => ({
        offset: 0,
        write: async () => 0,
        complete,
        cancel: async () => {
          throw new Error('temporary failure');
        }
      })
    });
    try {
      await connectTransport(f);
      const ticket = issueFileTicket({
        direction: 'UPLOAD',
        uploadId: randomUUID(),
        sha256: '0'.repeat(64),
        resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'x' },
        fileName: 'x',
        size: 0
      });
      const channel = openUploadCarrier(f);
      sendFileOpen(channel, 'file-upload', ticket);
      await vi.waitFor(() => expectUploadOffset(channel, 0));
      sendUploadFrame(channel, { type: 'FIN', streamId: 1 });
      await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
      f.service.handle({
        type: 'direct.cancel',
        directSessionId: 'transfer-0001',
        code: 'DIRECT_TRANSFER_CANCELLED'
      });
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
      finish();
      await vi.waitFor(() =>
        expect(f.events).toContainEqual(
          expect.objectContaining({ type: 'direct.error', code: 'DIRECT_UPLOAD_CLEANUP_FAILED' })
        )
      );
      expect(f.events).not.toContainEqual(expect.objectContaining({ type: 'direct.complete' }));
    } finally {
      f.service.dispose();
    }
  });

  it.each(['channel', 'control'])(
    'reauthorizes after %s disconnect and commits from the Node offset, not the requested offset',
    async (connection) => {
      const root = await mkdtemp(join(tmpdir(), 'mar-direct-resume-'));
      const uploads = new WorkspaceUploadService(
        () => undefined,
        () => root
      );
      const workspace = { id: 'workspace-1', path: root } as NodeWorkspace;
      const payload = Buffer.from('original');
      const sha256 = createHash('sha256').update(payload).digest('hex');
      const { uploadId } = await uploads.create(workspace, {
        name: 'file.bin',
        size: payload.length,
        sha256,
        overwrite: true,
        streamStaging: true
      });
      const descriptor: Extract<DirectFileOpen['transfer'], { direction: 'UPLOAD' }> = {
        direction: 'UPLOAD',
        uploadId,
        sha256,
        resource: { kind: 'WORKSPACE_FILE', workspaceId: workspace.id, path: 'file.bin' },
        fileName: 'file.bin',
        size: payload.length,
        overwrite: true,
        resumeOffset: 7
      };
      const f = await createFixture({
        openUpload: async (input) => {
          if (input.direction !== 'UPLOAD' || input.uploadId === undefined)
            throw new Error('Expected staged upload');
          return uploads.openStreamUpload(workspace, {
            uploadId: input.uploadId,
            path: input.resource.path,
            size: input.size,
            sha256: input.sha256,
            overwrite: input.overwrite === true
          });
        }
      });
      try {
        await writeFile(join(root, 'file.bin'), 'old target');
        await connectTransport(f);
        const firstTicket = issueFileTicket(descriptor);
        const first = openUploadCarrier(f);
        sendFileOpen(first, 'file-upload', firstTicket);
        await vi.waitFor(() => expectUploadOffset(first, 0));
        sendUploadFrame(first, { type: 'DATA', streamId: 1, bytes: payload.subarray(0, 3) });
        await vi.waitFor(() => expectUploadOffset(first, 3));
        if (connection === 'channel') first.close();
        else f.service.close('DIRECT_TRANSFER_CONTROL_UNAVAILABLE');
        expect(uploadState(uploads).uploads.size).toBe(1);
        expect(await readFile(join(root, 'file.bin'), 'utf8')).toBe('old target');

        await connectTransport(f);

        const resumedTicket = issueFileTicket(descriptor, 'transfer-0002');
        const resumed = openUploadCarrier(f);
        sendFileOpen(resumed, 'file-upload', resumedTicket);
        await vi.waitFor(() => expectUploadOffset(resumed, 3));
        sendUploadFrame(resumed, { type: 'DATA', streamId: 1, bytes: payload.subarray(3) });
        await vi.waitFor(() => expectUploadOffset(resumed, 8));
        sendUploadFrame(resumed, { type: 'FIN', streamId: 1 });
        await vi.waitFor(() =>
          expect(f.events).toContainEqual({
            type: 'direct.complete',
            directSessionId: 'transfer-0002',
            size: 8
          })
        );
        expect(await readFile(join(root, 'file.bin'), 'utf8')).toBe('old target');
        await uploads.complete(uploadId);
        expect(await readFile(join(root, 'file.bin'), 'utf8')).toBe('original');
        expect(uploadState(uploads).uploads.size).toBe(0);
      } finally {
        f.service.dispose();
        await uploads.shutdown();
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it('gives each transport the entire configured ICE range without sharing a socket', async () => {
    const peers: FakePeerConnection[] = [];
    const configurations: unknown[] = [];
    const service = await DirectTransferService.create({
      nodeGeneration: () => 'generation-1',
      send: () => undefined,
      udpPortRange: () => ({ begin: 50_000, end: 50_031 }),
      createPeerConnection: (configuration) => {
        configurations.push(configuration);
        const peer = new FakePeerConnection();
        peers.push(peer);
        return peer as unknown as NodeRTCPeerConnection;
      }
    });
    try {
      expect(peers).toHaveLength(0);
      for (const id of ['transport-0001', 'transport-0002']) service.handle(prepareCommand(id));
      expect(configurations).toEqual(
        Array(2).fill(
          expect.objectContaining({
            enableIceUdpMux: false,
            portRangeBegin: 50_000,
            portRangeEnd: 50_031
          })
        )
      );
      service.close();
      expect(peers.map((peer) => peer.connectionState)).toEqual(['closed', 'closed']);
    } finally {
      service.dispose();
    }
  });

  it('accepts new peers after control reconnect but not after disposal', async () => {
    const peer = new FakePeerConnection();
    const createPeerConnection = vi.fn(() => peer as unknown as NodeRTCPeerConnection);
    const { service } = await createFixture({ createPeerConnection });
    try {
      service.close();
      expect(service.handle(prepareCommand('transport-reconnected'))).toBe(true);
      expect(createPeerConnection).toHaveBeenCalledOnce();
      service.dispose();
      expect(peer.connectionState).toBe('closed');
      expect(service.handle(prepareCommand('transport-after-stop'))).toBe(false);
      expect(createPeerConnection).toHaveBeenCalledOnce();
    } finally {
      service.close();
    }
  });

  it('reports native peer creation failure as an unavailable connection without leaking details', async () => {
    const { service, events } = await createFixture({
      createPeerConnection: () => {
        throw new Error('native setup details');
      }
    });
    try {
      expect(service.handle(prepareCommand('transport-create'))).toBe(true);
      await vi.waitFor(() =>
        expect(events).toEqual([
          {
            type: 'direct.error',
            directSessionId: 'transport-create',
            code: 'DIRECT_CONNECTION_FAILED',
            message: 'The direct connection failed.'
          }
        ])
      );
    } finally {
      service.dispose();
    }
  });

  it('isolates occupied ports and retries a released single port without restarting the service', async () => {
    const occupied = createSocket('udp4');
    await new Promise<void>((resolve, reject) =>
      occupied.once('error', reject).bind(0, '0.0.0.0', resolve)
    );
    const { port } = occupied.address();
    const browser = new NodeRTCPeerConnection({ iceServers: [] });
    const channel = browser.createDataChannel(NODE_STREAM_CHANNEL_LABEL);
    const events: unknown[] = [];
    const service = await DirectTransferService.create({
      nodeGeneration: () => 'generation-1',
      send: (_, event) => events.push(event),
      udpPortRange: () => ({ begin: port, end: port })
    });
    let released = false;
    try {
      const offer = await browser.createOffer();
      await browser.setLocalDescription(offer);
      const start = (id: string) => {
        expect(service.handle(prepareCommand(id))).toBe(true);
        expect(
          service.handle({
            type: 'direct.signal',
            directSessionId: id,
            signal: { kind: 'OFFER', sdp: offer.sdp, fingerprint: browserFingerprint }
          })
        ).toBe(true);
      };
      start('transport-blocked');
      await vi.waitFor(() =>
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'direct.error',
            directSessionId: 'transport-blocked',
            code: 'DIRECT_CONNECTION_FAILED'
          })
        )
      );
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
      released = true;
      start('transport-retry');
      await vi.waitFor(() =>
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'direct.signal',
            directSessionId: 'transport-retry',
            signal: expect.objectContaining({ kind: 'ANSWER' })
          })
        )
      );
      start('transport-full');
      await vi.waitFor(() =>
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'direct.error',
            directSessionId: 'transport-full',
            code: 'DIRECT_CONNECTION_FAILED'
          })
        )
      );
      expect(events).not.toContainEqual(
        expect.objectContaining({ type: 'direct.error', directSessionId: 'transport-retry' })
      );
    } finally {
      if (!released) occupied.close();
      service.dispose();
      channel.close();
      browser.close();
    }
  });

  it('routes multiple upload streams over one carrier without closing its peer', async () => {
    const openUpload = vi.fn(async () => ({
      offset: 0,
      write: vi.fn(async (bytes: Uint8Array) => bytes.length),
      complete: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined)
    }));
    const f = await createFixture({ openUpload });
    await connectTransport(f);
    const channel = openUploadCarrier(f);
    for (const [index, id] of ['transfer-0001', 'transfer-0002'].entries()) {
      const streamId = index + 1;
      const ticket = issueFileTicket(
        {
          direction: 'UPLOAD',
          uploadId: randomUUID(),
          sha256: '0'.repeat(64),
          resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: `${id}.bin` },
          fileName: `${id}.bin`,
          size: 1
        },
        id
      );
      sendFileOpen(channel, 'file-upload', ticket, streamId);
      await vi.waitFor(() => expectUploadOffset(channel, 0, streamId));
      sendUploadFrame(channel, { type: 'DATA', streamId, bytes: Uint8Array.of(1) });
      await vi.waitFor(() => expectUploadOffset(channel, 1, streamId));
      sendUploadFrame(channel, { type: 'FIN', streamId });
      await vi.waitFor(() =>
        expect(f.events).toContainEqual({
          type: 'direct.complete',
          directSessionId: id,
          size: 1
        })
      );
    }
    expect(openUpload).toHaveBeenCalledTimes(2);
    expect(f.peer.connectionState).toBe('connected');
    f.service.dispose();
  });

  it('keeps an uncommitted upload when its DataChannel disconnects', async () => {
    const cancel = vi.fn(async () => undefined);
    const openUpload = vi.fn(async () => ({
      offset: 2,
      write: vi.fn(async (bytes: Uint8Array) => 2 + bytes.length),
      complete: vi.fn(async () => undefined),
      cancel
    }));
    const f = await createFixture({ openUpload });
    await connectTransport(f);
    const ticket = issueFileTicket({
      direction: 'UPLOAD',
      uploadId: randomUUID(),
      sha256: '0'.repeat(64),
      resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'file.bin' },
      fileName: 'file.bin',
      size: 4
    });
    const channel = openUploadCarrier(f);
    sendFileOpen(channel, 'file-upload', ticket);
    await vi.waitFor(() => expectUploadOffset(channel, 2));
    channel.close();
    await vi.waitFor(() =>
      expect(f.events).toContainEqual(
        expect.objectContaining({ type: 'direct.error', code: 'DIRECT_CHANNEL_CLOSED' })
      )
    );
    expect(cancel).not.toHaveBeenCalled();
    f.service.dispose();
  });

  it('does not commit a short upload and keeps the shared carrier open', async () => {
    const complete = vi.fn(async () => undefined);
    const cancel = vi.fn(async () => undefined);
    const f = await createFixture({
      openUpload: async () => ({ offset: 0, write: async () => 1, complete, cancel })
    });
    try {
      await connectTransport(f);
      const ticket = issueFileTicket({
        direction: 'UPLOAD',
        uploadId: randomUUID(),
        sha256: '0'.repeat(64),
        resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'x' },
        fileName: 'x',
        size: 2
      });
      const channel = openUploadCarrier(f);
      sendFileOpen(channel, 'file-upload', ticket);
      await vi.waitFor(() => expectUploadOffset(channel, 0));
      sendUploadFrame(channel, { type: 'DATA', streamId: 1, bytes: Uint8Array.of(1) });
      sendUploadFrame(channel, { type: 'FIN', streamId: 1 });
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      expect(channel.sent.map(decodeNodeStreamFrame)).toContainEqual({
        type: 'RESET',
        streamId: 1,
        code: 'DIRECT_INTEGRITY_FAILED'
      });
      expect(complete).not.toHaveBeenCalled();
      expect(channel.readyState).toBe('open');
    } finally {
      f.service.dispose();
    }
  });

  it('streams only the requested Range and reports its transferred length', async () => {
    const f = await createFixture({
      openDownload: async () => ({
        offset: 4,
        chunks: (async function* () {
          yield new Uint8Array([4, 5, 6]);
        })()
      })
    });
    await connectTransport(f);
    const rangeTicket = issueFileTicket({
      direction: 'DOWNLOAD',
      resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'file.bin' },
      fileName: 'file.bin',
      revision: 'revision-1',
      size: 10,
      range: { offset: 4, length: 3 }
    });
    const channel = new FakeDataChannel();
    channel.label = NODE_STREAM_CHANNEL_LABEL;
    f.peer.attach(channel);
    sendFileOpen(channel, 'file-download', rangeTicket);
    await vi.waitFor(() =>
      expect(channel.sent.map(decodeNodeStreamFrame)).toEqual([
        { type: 'OPENED', streamId: 1 },
        { type: 'DATA', streamId: 1, bytes: Uint8Array.of(4, 5, 6) },
        { type: 'FIN', streamId: 1 }
      ])
    );
    expect(f.events).not.toContainEqual(expect.objectContaining({ type: 'direct.complete' }));
    sendFileOpen(channel, 'file-download', rangeTicket, 2);
    await vi.waitFor(() =>
      expect(channel.sent.map(decodeNodeStreamFrame)).toContainEqual({
        type: 'RESET',
        streamId: 2,
        code: 'RESOURCE_DENIED'
      })
    );
    channel.receive(encodeNodeStreamFrame({ type: 'FIN', streamId: 1 }).buffer);
    await vi.waitFor(() =>
      expect(f.events).toContainEqual({
        type: 'direct.complete',
        directSessionId: 'transfer-0001',
        size: 3
      })
    );
    expect(f.peer.connectionState).toBe('connected');
    f.service.dispose();
  });

  it.each([
    [
      'an expired ticket',
      () =>
        issueFileTicket(uploadDescriptor(), 'transfer-0001', 900, 'file-upload', fileTicketKey, 100)
    ],
    [
      'a ticket signed by another carrier',
      () =>
        issueFileTicket(uploadDescriptor(), 'transfer-0001', 900, 'file-upload', otherFileTicketKey)
    ],
    [
      'a ticket for another kind',
      () => issueFileTicket(uploadDescriptor(), 'transfer-0001', 900, 'file-download')
    ],
    ['an unsigned ticket', () => 'g'.repeat(32)]
  ])(
    'rejects %s on the real carrier without reaching the file handler or disturbing the carrier',
    async (_failure, ticket) => {
      const openUpload = vi.fn(async () => ({
        offset: 0,
        write: vi.fn(async (bytes: Uint8Array) => bytes.length),
        complete: vi.fn(async () => undefined),
        cancel: vi.fn(async () => undefined)
      }));
      const f = await createFixture({ openUpload });
      try {
        await connectTransport(f);
        const channel = openUploadCarrier(f);
        sendFileOpen(channel, 'file-upload', ticket());
        await vi.waitFor(() =>
          expect(channel.sent.map(decodeNodeStreamFrame)).toContainEqual({
            type: 'RESET',
            streamId: 1,
            code: 'RESOURCE_DENIED'
          })
        );
        expect(openUpload).not.toHaveBeenCalled();
        expect(f.events).not.toContainEqual(expect.objectContaining({ type: 'direct.opened' }));

        // The carrier survives; an admitted ticket still opens its own stream.
        sendFileOpen(channel, 'file-upload', issueFileTicket(uploadDescriptor()), 2);
        await vi.waitFor(() => expectUploadOffset(channel, 0, 2));
        expect(openUpload).toHaveBeenCalledOnce();
        expect(f.peer.connectionState).toBe('connected');
      } finally {
        f.service.dispose();
      }
    }
  );

  it('renews a transport lease and cascades its final cancellation to active tasks', async () => {
    const cancel = vi.fn(async () => undefined);
    const f = await createFixture({
      openUpload: async () => ({
        offset: 0,
        write: async () => 0,
        complete: async () => undefined,
        cancel
      })
    });
    await connectTransport(f);
    const ticket = issueFileTicket({
      direction: 'UPLOAD',
      uploadId: randomUUID(),
      sha256: '0'.repeat(64),
      resource: { kind: 'WORKSPACE_FILE', workspaceId: 'workspace-1', path: 'x' },
      fileName: 'x',
      size: 1
    });
    const channel = openUploadCarrier(f);
    sendFileOpen(channel, 'file-upload', ticket);
    await vi.waitFor(() => expectUploadOffset(channel, 0));
    f.setNow(180);
    f.service.handle({
      type: 'direct.heartbeat',
      directSessionId: 'transport-0001',
      expiresAt: 1_200
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(f.peer.connectionState).toBe('connected');
    f.service.handle({
      type: 'direct.cancel',
      directSessionId: 'transport-0001',
      code: 'DIRECT_ACCESS_REVOKED'
    });
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(channel.readyState).toBe('closed'));
    expect(f.peer.connectionState).toBe('closed');
    f.service.dispose();
  });
});
