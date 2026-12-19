import type { NodeStream } from '@myagentroam/protocol/node-stream';
import { createUuid } from '../util/uuid.js';
import {
  receiveWorkspaceDownload,
  type WorkspaceDownloadSink
} from './workspace-download-stream.js';
import { sendWorkspaceUpload } from './workspace-upload-stream.js';
import {
  bindNodeDirectPath,
  NODE_STREAM_CHANNEL_LABEL,
  NODE_STREAM_RTC_PROTOCOL,
  rtcNodeStreamCarrier
} from '@myagentroam/protocol/node-stream-path';
import type {
  DirectBrowserMessage,
  DirectPrepareRequest,
  DirectServerMessage,
  DirectSignal,
  DirectTransferDescriptor
} from '@myagentroam/protocol';

const TRANSPORT_TIMEOUT_MS = 3_000;
const PREPARE_TIMEOUT_MS = 3_000;
const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000] as const;
const MAX_HOST_CANDIDATES = 32;
const HEARTBEAT_MS = 10_000;

type TransportResult = 'DIRECT_AVAILABLE' | 'RELAY_ONLY' | 'STALE';

export interface DirectTransportNetworkInfo {
  readonly scope: 'LOOPBACK' | 'PRIVATE' | 'PUBLIC' | 'VPN_TUN' | 'UNKNOWN';
  readonly ipVersion: 'IPV4' | 'IPV6' | 'UNKNOWN';
  readonly protocol: 'UDP' | 'TCP' | 'UNKNOWN';
  readonly interfaceType: 'ETHERNET' | 'WIFI' | 'CELLULAR' | 'VPN' | 'LOOPBACK' | 'UNKNOWN';
}

interface TransportRequest {
  requestId: string;
  readonly nodeId: string;
  readonly nodeGeneration: string;
  readonly resolve: (result: Exclude<TransportResult, 'STALE'>) => void;
  readonly promise: Promise<Exclude<TransportResult, 'STALE'>>;
  timer: ReturnType<typeof setTimeout>;
  attempt: number;
}

interface TransportSession {
  readonly request: TransportRequest;
  readonly directSessionId: string;
  readonly peer: RTCPeerConnection;
  readonly streamChannel: RTCDataChannel;
  readonly streamPath: ReturnType<typeof bindNodeDirectPath>;
  readonly sentCandidateKeys: Set<string>;
  readonly desktopChannels: Map<
    string,
    { channel: RTCDataChannel; timer: ReturnType<typeof setTimeout> }
  >;
  readonly desktopWaiters: Map<
    string,
    { resolve: (channel: RTCDataChannel) => void; reject: (error: Error) => void }
  >;
  readonly desktopTaken: Set<string>;
  serverOpened: boolean;
  peerConnected: boolean;
  heartbeat?: ReturnType<typeof setInterval>;
}

interface TransferRequest {
  readonly requestId: string;
  readonly nodeId: string;
  readonly nodeGeneration: string;
  readonly transportSessionId: string;
  readonly descriptor: DirectTransferDescriptor;
  readonly resolve: (stream: NodeStream | undefined) => void;
  readonly reject: (error: Error) => void;
  readonly removeAbort: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface TransferSession {
  readonly directSessionId: string;
  readonly request: TransferRequest;
  readonly path: TransportSession['streamPath'];
  readonly scope: AbortController;
  heartbeat?: ReturnType<typeof setInterval>;
  stream?: NodeStream;
}

export interface FileTransferInput {
  readonly nodeId: string;
  readonly nodeGeneration: string;
  readonly descriptor: DirectTransferDescriptor;
  readonly onProgress?: (offset: number) => void;
  readonly signal?: AbortSignal;
}

const FILE_PREPARE_UNAVAILABLE = new Set([
  'DIRECT_UNAVAILABLE',
  'DIRECT_TRANSFER_UNAVAILABLE',
  'DIRECT_PREPARE_TIMEOUT',
  'DIRECT_CONNECTION_FAILED',
  'DIRECT_CHANNEL_CLOSED',
  'DIRECT_TRANSFER_CONTROL_UNAVAILABLE',
  'DIRECT_NODE_OFFLINE',
  'DIRECT_NODE_INVALIDATED',
  'DIRECT_NETWORK_CHANGED'
]);

export interface WorkspaceDirectTransferServiceOptions {
  readonly send: (message: DirectBrowserMessage) => boolean;
  readonly createPeerConnection?: () => RTCPeerConnection;
  readonly randomId?: () => string;
  readonly probeTimeoutMs?: number;
  readonly onProbeResultChange?: () => void;
  readonly onTransportReady?: (nodeId: string) => void;
  readonly shouldRetryProbe?: (nodeId: string, nodeGeneration: string) => boolean;
  readonly probeRetryDelaysMs?: readonly number[];
}

/** Owns Web Direct peers, carrier readiness, and probe retries; callers own logical path selection. */
export function createWorkspaceDirectTransferService(
  options: WorkspaceDirectTransferServiceOptions
) {
  const transportRequests = new Map<string, TransportRequest>();
  const transportsBySession = new Map<string, TransportSession>();
  const transportsByNode = new Map<string, TransportSession>();
  const transferRequests = new Map<string, TransferRequest>();
  const transfers = new Map<string, TransferSession>();
  const networkInfoByNode = new Map<string, DirectTransportNetworkInfo>();
  const deferredReleaseNodes = new Set<string>();
  const channelReferences = new Map<string, number>();
  const retries = new Map<
    string,
    { generation: string; attempt: number; timer: ReturnType<typeof setTimeout> | undefined }
  >();
  const createPeerConnection =
    options.createPeerConnection ?? (() => new RTCPeerConnection({ iceServers: [] }));
  const randomId = options.randomId ?? (() => createUuid().replaceAll('-', ''));
  const transportTimeoutMs = options.probeTimeoutMs ?? TRANSPORT_TIMEOUT_MS;
  const retryDelaysMs = options.probeRetryDelaysMs ?? RETRY_DELAYS_MS;

  function result(nodeId: string, nodeGeneration: string): TransportResult {
    const transport = transportsByNode.get(nodeId);
    if (transport === undefined || transport.request.nodeGeneration !== nodeGeneration)
      return 'STALE';
    return transportReady(transport) ? 'DIRECT_AVAILABLE' : 'RELAY_ONLY';
  }

  function isConnected(nodeId: string, nodeGeneration: string): boolean {
    return result(nodeId, nodeGeneration) === 'DIRECT_AVAILABLE';
  }

  function acquireClientTransport(
    nodeId: string,
    nodeGeneration: string
  ):
    | {
        readonly transportSessionId: string;
        readonly nodeGeneration: string;
        readonly streamPath: TransportSession['streamPath'] | undefined;
        createChannel(label: string): RTCDataChannel;
        release(): void;
      }
    | undefined {
    const transport = transportsByNode.get(nodeId);
    if (
      transport === undefined ||
      transport.request.nodeGeneration !== nodeGeneration ||
      !transportReady(transport)
    )
      return undefined;
    channelReferences.set(nodeId, (channelReferences.get(nodeId) ?? 0) + 1);
    let released = false;
    return {
      transportSessionId: transport.directSessionId,
      nodeGeneration: transport.request.nodeGeneration,
      get streamPath() {
        return transportReady(transport) && !transport.streamPath.closed && !released
          ? transport.streamPath
          : undefined;
      },
      createChannel: (label) => {
        if (!transportReady(transport) || transportsByNode.get(nodeId) !== transport)
          throw new Error('DIRECT_TRANSPORT_UNAVAILABLE');
        return transport.peer.createDataChannel(label, { ordered: true });
      },
      release: () => {
        if (released) return;
        released = true;
        const remaining = (channelReferences.get(nodeId) ?? 1) - 1;
        if (remaining > 0) channelReferences.set(nodeId, remaining);
        else channelReferences.delete(nodeId);
        releaseDeferredTransport(nodeId);
      }
    };
  }

  function acquireDesktopTransport(nodeId: string, nodeGeneration: string) {
    const transport = transportsByNode.get(nodeId);
    if (
      !transport ||
      transport.request.nodeGeneration !== nodeGeneration ||
      !transportReady(transport)
    )
      return undefined;
    channelReferences.set(nodeId, (channelReferences.get(nodeId) ?? 0) + 1);
    const pending = new Set<string>();
    let released = false;
    return {
      transportSessionId: transport.directSessionId,
      nodeGeneration,
      maxMessageBytes: Math.min(16_384, transport.peer.sctp?.maxMessageSize || 16_384),
      waitChannel(attachmentId: string, signal: AbortSignal): Promise<RTCDataChannel> {
        if (
          released ||
          signal.aborted ||
          transportsByNode.get(nodeId) !== transport ||
          !transportReady(transport) ||
          !/^[A-Za-z0-9_-]{8,128}$/u.test(attachmentId) ||
          transport.desktopTaken.has(attachmentId) ||
          transport.desktopWaiters.has(attachmentId) ||
          transport.desktopWaiters.size >= 4
        )
          return Promise.reject(new Error('DESKTOP_TRANSPORT_ERROR'));
        const cached = transport.desktopChannels.get(attachmentId);
        if (cached) {
          transport.desktopChannels.delete(attachmentId);
          clearTimeout(cached.timer);
          cached.channel.onmessage = null;
          cached.channel.onclose = null;
          if (cached.channel.readyState === 'closed' || cached.channel.readyState === 'closing')
            return Promise.reject(new Error('DESKTOP_TRANSPORT_ERROR'));
          rememberDesktopChannel(transport, attachmentId, cached.channel);
          return Promise.resolve(cached.channel);
        }
        pending.add(attachmentId);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => abort(), 15_000);
          const finish = () => {
            clearTimeout(timer);
            pending.delete(attachmentId);
            transport.desktopWaiters.delete(attachmentId);
            signal.removeEventListener('abort', abort);
          };
          const abort = () => {
            finish();
            reject(new Error('DESKTOP_TRANSPORT_ERROR'));
          };
          transport.desktopWaiters.set(attachmentId, {
            resolve: (channel) => {
              finish();
              resolve(channel);
            },
            reject: (error) => {
              finish();
              reject(error);
            }
          });
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) abort();
        });
      },
      release(): void {
        if (released) return;
        released = true;
        for (const id of pending)
          transport.desktopWaiters.get(id)?.reject(new Error('DESKTOP_TRANSPORT_ERROR'));
        const remaining = (channelReferences.get(nodeId) ?? 1) - 1;
        if (remaining > 0) channelReferences.set(nodeId, remaining);
        else channelReferences.delete(nodeId);
        releaseDeferredTransport(nodeId);
      }
    };
  }

  function networkInfo(
    nodeId: string,
    nodeGeneration: string
  ): DirectTransportNetworkInfo | undefined {
    return isConnected(nodeId, nodeGeneration) ? networkInfoByNode.get(nodeId) : undefined;
  }

  function probe(
    nodeId: string,
    nodeGeneration: string
  ): Promise<'DIRECT_AVAILABLE' | 'RELAY_ONLY'> {
    return ensureTransport(nodeId, nodeGeneration);
  }

  function ensureTransport(
    nodeId: string,
    nodeGeneration: string
  ): Promise<'DIRECT_AVAILABLE' | 'RELAY_ONLY'> {
    // Starting a probe consumes its timer, not the same-generation failure history.
    const retry = retries.get(nodeId);
    if (retry !== undefined) {
      if (retry.generation !== nodeGeneration) clearRetry(nodeId);
      else if (retry.timer !== undefined) {
        clearTimeout(retry.timer);
        retry.timer = undefined;
      }
    }
    deferredReleaseNodes.delete(nodeId);
    const current = transportsByNode.get(nodeId);
    if (current !== undefined && current.request.nodeGeneration === nodeGeneration) {
      if (transportReady(current)) return Promise.resolve('DIRECT_AVAILABLE');
      return current.request.promise;
    }
    if (current !== undefined) closeTransport(current, 'DIRECT_NODE_GENERATION_MISMATCH', false);
    for (const request of transportRequests.values()) {
      if (request.nodeId !== nodeId) continue;
      if (request.nodeGeneration === nodeGeneration) return request.promise;
      // Retire a superseded prepare before its late reply can install an old peer.
      retireTransportRequest(request);
    }
    let resolve!: (result: 'DIRECT_AVAILABLE' | 'RELAY_ONLY') => void;
    const promise = new Promise<'DIRECT_AVAILABLE' | 'RELAY_ONLY'>(
      (complete) => (resolve = complete)
    );
    const request: TransportRequest = {
      requestId: randomId(),
      nodeId,
      nodeGeneration,
      resolve,
      promise,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
      attempt: 1
    };
    beginTransport(request);
    return promise;
  }

  function beginTransport(request: TransportRequest): void {
    request.timer = setTimeout(
      () => failTransportRequest(request.requestId, 'DIRECT_CONNECTION_TIMEOUT'),
      transportTimeoutMs
    );
    transportRequests.set(request.requestId, request);
    const prepare: DirectPrepareRequest = {
      type: 'direct.prepare',
      requestId: request.requestId,
      nodeId: request.nodeId,
      nodeGeneration: request.nodeGeneration,
      purpose: 'TRANSPORT'
    };
    if (!options.send(prepare))
      failTransportRequest(request.requestId, 'DIRECT_TRANSFER_UNAVAILABLE');
  }

  async function upload(input: FileTransferInput & { readonly file: File }): Promise<void> {
    if (input.descriptor.direction !== 'UPLOAD') throw new Error('DIRECT_TRANSFER_INVALID');
    const signal = input.signal ?? new AbortController().signal;
    const stream = await openFileStream(
      input.nodeId,
      input.nodeGeneration,
      input.descriptor,
      signal
    );
    if (stream === undefined) throw new Error('DIRECT_UNAVAILABLE');
    try {
      await sendWorkspaceUpload(stream, input.file, signal, input.onProgress);
    } catch (error) {
      stream.close();
      throw workspaceTransferError(error);
    }
  }

  async function download(
    input: FileTransferInput & { readonly sink: WorkspaceDownloadSink }
  ): Promise<void> {
    try {
      if (input.descriptor.direction !== 'DOWNLOAD') throw new Error('DIRECT_TRANSFER_INVALID');
      const signal = input.signal ?? new AbortController().signal;
      const stream = await openFileStream(
        input.nodeId,
        input.nodeGeneration,
        input.descriptor,
        signal
      );
      if (stream === undefined) throw new Error('DIRECT_UNAVAILABLE');
      try {
        await receiveWorkspaceDownload(
          stream,
          input.sink,
          transferredSize(input.descriptor),
          signal,
          input.onProgress
        );
      } catch (error) {
        stream.close();
        throw workspaceTransferError(error);
      }
    } catch (error) {
      await input.sink.abort().catch(() => undefined);
      throw error;
    }
  }

  /** Prepares authorization and leases only; consumers own the resulting file byte stream. */
  function openFileStream(
    nodeId: string,
    nodeGeneration: string,
    descriptor: DirectTransferDescriptor,
    signal: AbortSignal
  ): Promise<NodeStream | undefined> {
    if (signal.aborted) return Promise.reject(new Error('DIRECT_TRANSFER_CANCELLED'));
    const transport = connectedTransport(nodeId, nodeGeneration);
    if (transport === undefined || transport.streamPath.closed) return Promise.resolve(undefined);
    const requestId = randomId();
    const { promise, resolve, reject } = Promise.withResolvers<NodeStream | undefined>();
    const abort = () => failTransferRequest(requestId, 'DIRECT_TRANSFER_CANCELLED');
    const request: TransferRequest = {
      requestId,
      nodeId,
      nodeGeneration,
      transportSessionId: transport.directSessionId,
      descriptor,
      resolve,
      reject,
      removeAbort: () => signal.removeEventListener('abort', abort),
      timer: setTimeout(
        () => failTransferRequest(requestId, 'DIRECT_PREPARE_TIMEOUT'),
        PREPARE_TIMEOUT_MS
      )
    };
    transferRequests.set(requestId, request);
    signal.addEventListener('abort', abort, { once: true });
    if (!sendTransferPrepare(request))
      failTransferRequest(requestId, 'DIRECT_TRANSFER_UNAVAILABLE');
    return promise;
  }

  function sendTransferPrepare(request: TransferRequest): boolean {
    return options.send({
      type: 'direct.prepare',
      requestId: request.requestId,
      nodeId: request.nodeId,
      nodeGeneration: request.nodeGeneration,
      purpose: 'TRANSFER',
      transportSessionId: request.transportSessionId,
      transfer: request.descriptor
    });
  }

  function handle(message: DirectServerMessage): void {
    if (message.type === 'direct.error' && message.requestId !== undefined) {
      if (transportRequests.has(message.requestId))
        failTransportRequest(message.requestId, message.code);
      else if (transferRequests.has(message.requestId))
        failTransferRequest(message.requestId, message.code);
      return;
    }
    if (message.type === 'direct.prepared') {
      if (message.purpose === 'TRANSPORT')
        void startTransport(message.requestId, message.directSessionId);
      else
        startTransfer(
          message.requestId,
          message.directSessionId,
          message.transportSessionId,
          message.grant
        );
      return;
    }
    const transport = transportsBySession.get(message.directSessionId ?? '');
    if (transport !== undefined) {
      handleTransportMessage(transport, message);
      return;
    }
    const transfer = transfers.get(message.directSessionId ?? '');
    if (transfer !== undefined) handleTransferMessage(transfer, message);
  }

  async function startTransport(requestId: string, directSessionId: string): Promise<void> {
    const request = transportRequests.get(requestId);
    if (request === undefined) return;
    try {
      const peer = createPeerConnection();
      // The SDP bootstrap is also the carrier; byte streams do not create their own channels.
      const streamChannel = peer.createDataChannel(NODE_STREAM_CHANNEL_LABEL, {
        ordered: true,
        protocol: NODE_STREAM_RTC_PROTOCOL
      });
      const transport: TransportSession = {
        request,
        directSessionId,
        peer,
        streamChannel,
        streamPath: bindNodeDirectPath({
          carrier: rtcNodeStreamCarrier(streamChannel),
          maxStreams: 32
        }),
        sentCandidateKeys: new Set(),
        desktopChannels: new Map(),
        desktopWaiters: new Map(),
        desktopTaken: new Set(),
        serverOpened: false,
        peerConnected: false
      };
      peer.ondatachannel = (event) => receiveDesktopChannel(transport, event.channel);
      transportsBySession.set(directSessionId, transport);
      transportsByNode.set(request.nodeId, transport);
      streamChannel.addEventListener('open', () => finishTransportIfReady(transport), {
        once: true
      });
      streamChannel.addEventListener(
        'close',
        () => closeTransport(transport, 'DIRECT_CHANNEL_CLOSED', false),
        { once: true }
      );
      configureTransport(transport);
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      const localSdp = peer.localDescription?.sdp;
      const sdp = stripIceCandidates(localSdp, transport.sentCandidateKeys);
      const localFingerprint = fingerprint(localSdp);
      if (sdp === undefined || localFingerprint === undefined)
        throw new Error('DIRECT_FINGERPRINT_INVALID');
      options.send({
        type: 'direct.signal',
        directSessionId,
        signal: { kind: 'OFFER', sdp, fingerprint: localFingerprint }
      });
    } catch (error) {
      const transport = transportsBySession.get(directSessionId);
      if (transport !== undefined) closeTransport(transport, errorCode(error));
      else failTransportRequest(requestId, errorCode(error));
    }
  }

  function configureTransport(transport: TransportSession): void {
    const { peer, directSessionId } = transport;
    peer.onicecandidate = (event) => {
      const candidate = event.candidate;
      if (candidate === null) {
        options.send({
          type: 'direct.signal',
          directSessionId,
          signal: { kind: 'END_OF_CANDIDATES' }
        });
        return;
      }
      const json = candidate.toJSON();
      if (
        typeof json.candidate !== 'string' ||
        !acceptHostCandidate(json.candidate, transport.sentCandidateKeys)
      )
        return;
      options.send({
        type: 'direct.signal',
        directSessionId,
        signal: {
          kind: 'CANDIDATE',
          candidate: {
            candidate: json.candidate,
            sdpMid: json.sdpMid ?? null,
            sdpMLineIndex: json.sdpMLineIndex ?? null
          }
        }
      });
    };
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === 'connected') {
        transport.peerConnected = true;
        options.send({ type: 'direct.connected', directSessionId });
        finishTransportIfReady(transport);
      }
      if (peer.connectionState === 'failed' || peer.connectionState === 'closed')
        closeTransport(transport, 'DIRECT_CONNECTION_FAILED', false);
    };
  }

  function handleTransportMessage(transport: TransportSession, message: DirectServerMessage): void {
    if (message.type === 'direct.signal') {
      void applySignal(transport.peer, message.signal).catch(() =>
        closeTransport(transport, 'DIRECT_SIGNAL_INVALID')
      );
      return;
    }
    if (message.type === 'direct.opened') {
      transport.serverOpened = true;
      finishTransportIfReady(transport);
      return;
    }
    if (message.type === 'direct.error' || message.type === 'direct.closed')
      closeTransport(transport, message.code, false);
  }

  function finishTransportIfReady(transport: TransportSession): void {
    if (
      transportsBySession.get(transport.directSessionId) !== transport ||
      !transportReady(transport)
    )
      return;
    if (transportRequests.delete(transport.request.requestId)) {
      // Keep the existing deadline until the shared byte carrier is usable, not just the ICE peer.
      clearTimeout(transport.request.timer);
      clearRetry(transport.request.nodeId);
      // Keep the bootstrap channel owned by the transport until transport teardown.
      transport.heartbeat = setInterval(() => {
        if (!options.send({ type: 'direct.heartbeat', directSessionId: transport.directSessionId }))
          closeTransport(transport, 'DIRECT_TRANSFER_CONTROL_UNAVAILABLE');
      }, HEARTBEAT_MS);
      transport.request.resolve('DIRECT_AVAILABLE');
      options.onTransportReady?.(transport.request.nodeId);
    }
    options.onProbeResultChange?.();
    void captureTransportNetworkInfo(transport);
  }

  async function captureTransportNetworkInfo(transport: TransportSession): Promise<void> {
    if (typeof transport.peer.getStats !== 'function') return;
    try {
      const info = classifySelectedCandidatePair(await transport.peer.getStats());
      if (
        info === undefined ||
        transportsByNode.get(transport.request.nodeId) !== transport ||
        !transportReady(transport)
      )
        return;
      networkInfoByNode.set(transport.request.nodeId, info);
      options.onProbeResultChange?.();
    } catch {
      // Network details are optional diagnostics and never affect transfer availability.
    }
  }

  function startTransfer(
    requestId: string,
    directSessionId: string,
    transportSessionId: string | undefined,
    grant: string | undefined
  ): void {
    const request = transferRequests.get(requestId);
    const transport = transportsBySession.get(transportSessionId ?? '');
    if (
      request === undefined ||
      grant === undefined ||
      transport === undefined ||
      request.transportSessionId !== transport.directSessionId ||
      !transportReady(transport)
    ) {
      options.send({ type: 'direct.cancel', directSessionId });
      if (request !== undefined) failTransferRequest(requestId, 'DIRECT_TRANSFER_UNAVAILABLE');
      return;
    }
    const session: TransferSession = {
      request,
      directSessionId,
      path: transport.streamPath,
      scope: new AbortController()
    };
    // A transfer session starts with OPEN, not while waiting for the file ticket.
    transfers.set(directSessionId, session);
    void openTransfer(session, grant);
  }

  function handleTransferMessage(session: TransferSession, message: DirectServerMessage): void {
    if (message.type === 'direct.error' || message.type === 'direct.closed')
      finishTransfer(session, message.code);
  }

  async function openTransfer(session: TransferSession, grant: string): Promise<void> {
    session.heartbeat = setInterval(
      () => options.send({ type: 'direct.heartbeat', directSessionId: session.directSessionId }),
      HEARTBEAT_MS
    );
    const signal = session.scope.signal;
    try {
      const kind =
        session.request.descriptor.direction === 'UPLOAD' ? 'file-upload' : 'file-download';
      // A rejected OPEN is final. Undefined means no OPEN reached the carrier.
      const stream = await session.path.openStream({ kind, grant }, signal);
      if (signal.aborted) {
        stream?.close();
        return;
      }
      clearTimeout(session.request.timer);
      if (stream === undefined) {
        options.send({ type: 'direct.cancel', directSessionId: session.directSessionId });
        session.request.resolve(undefined);
        finishTransfer(session);
        return;
      }
      session.stream = stream;
      session.request.resolve(stream);
      // FIN/RESET settles the bytes. Node also reports completion to retire its Server lease.
      void stream.finished.then(() => finishTransfer(session));
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof Error ? error.message : 'DIRECT_TRANSFER_FAILED';
      if (code !== 'NODE_STREAM_DISCONNECTED')
        options.send({ type: 'direct.cancel', directSessionId: session.directSessionId });
      finishTransfer(session, code);
    }
  }

  function retireTransportRequest(request: TransportRequest): void {
    transportRequests.delete(request.requestId);
    clearTimeout(request.timer);
    request.resolve('RELAY_ONLY');
  }

  function failTransportRequest(requestId: string, code: string): void {
    const request = transportRequests.get(requestId);
    if (request === undefined) return;
    transportRequests.delete(requestId);
    clearTimeout(request.timer);
    const transport = [...transportsBySession.values()].find((item) => item.request === request);
    if (transport !== undefined) removeTransport(transport, code, true);
    if (request.attempt === 1) {
      request.attempt = 2;
      request.requestId = randomId();
      beginTransport(request);
      return;
    }
    request.resolve('RELAY_ONLY');
    scheduleRetry(request.nodeId, request.nodeGeneration);
    options.onProbeResultChange?.();
  }

  function closeTransport(transport: TransportSession, code: string, notifyServer = true): void {
    if (!removeTransport(transport, code, notifyServer)) return;
    transport.request.resolve('RELAY_ONLY');
    scheduleRetry(transport.request.nodeId, transport.request.nodeGeneration);
    options.onProbeResultChange?.();
  }

  function receiveDesktopChannel(transport: TransportSession, channel: RTCDataChannel): void {
    const match = /^mar-desktop-([A-Za-z0-9_-]{8,128})$/u.exec(channel.label);
    if (
      !match ||
      transportsBySession.get(transport.directSessionId) !== transport ||
      !channel.ordered ||
      channel.maxRetransmits !== null ||
      channel.maxPacketLifeTime !== null
    ) {
      channel.close();
      return;
    }
    const id = match[1]!;
    if (transport.desktopTaken.has(id)) {
      channel.close();
      return;
    }
    const waiter = transport.desktopWaiters.get(id);
    if (waiter) {
      rememberDesktopChannel(transport, id, channel);
      waiter.resolve(channel);
      return;
    }
    if (transport.desktopChannels.has(id) || transport.desktopChannels.size >= 4) {
      channel.close();
      return;
    }
    const discard = () => {
      const current = transport.desktopChannels.get(id);
      if (current?.channel !== channel) return;
      clearTimeout(current.timer);
      transport.desktopChannels.delete(id);
      channel.onmessage = null;
      channel.onclose = null;
      channel.close();
    };
    const timer = setTimeout(discard, 15_000);
    transport.desktopChannels.set(id, { channel, timer });
    channel.onmessage = discard;
    channel.onclose = discard;
  }

  function rememberDesktopChannel(
    transport: TransportSession,
    id: string,
    channel: RTCDataChannel
  ): void {
    transport.desktopTaken.add(id);
    channel.addEventListener('close', () => transport.desktopTaken.delete(id), { once: true });
  }

  function removeTransport(
    transport: TransportSession,
    code: string,
    notifyServer: boolean
  ): boolean {
    if (!transportsBySession.delete(transport.directSessionId)) return false;
    for (const waiter of transport.desktopWaiters.values()) waiter.reject(new Error(code));
    for (const { channel, timer } of transport.desktopChannels.values()) {
      clearTimeout(timer);
      channel.onmessage = null;
      channel.onclose = null;
      channel.close();
    }
    transport.desktopChannels.clear();
    transport.desktopTaken.clear();
    transport.peer.ondatachannel = null;
    if (transportsByNode.get(transport.request.nodeId) === transport)
      transportsByNode.delete(transport.request.nodeId);
    networkInfoByNode.delete(transport.request.nodeId);
    transportRequests.delete(transport.request.requestId);
    clearTimeout(transport.request.timer);
    if (transport.heartbeat !== undefined) clearInterval(transport.heartbeat);
    transport.streamPath.close();
    for (const transfer of [...transfers.values()])
      if (transfer.request.transportSessionId === transport.directSessionId)
        finishTransfer(transfer, code);
    if (notifyServer)
      options.send({ type: 'direct.cancel', directSessionId: transport.directSessionId });
    transport.peer.close();
    return true;
  }

  function failTransferRequest(requestId: string, code: string): void {
    const request = transferRequests.get(requestId);
    if (request === undefined) return;
    const session = [...transfers.values()].find((item) => item.request === request);
    if (session !== undefined) {
      options.send({ type: 'direct.cancel', directSessionId: session.directSessionId });
      finishTransfer(session, code === 'DIRECT_PREPARE_TIMEOUT' ? 'DIRECT_OPEN_TIMEOUT' : code);
      return;
    }
    transferRequests.delete(requestId);
    clearTimeout(request.timer);
    request.removeAbort();
    if (FILE_PREPARE_UNAVAILABLE.has(code)) request.resolve(undefined);
    else request.reject(new Error(code));
    releaseDeferredTransport(request.nodeId);
  }

  function finishTransfer(session: TransferSession, code?: string): void {
    if (!transfers.delete(session.directSessionId)) return;
    const request = session.request;
    transferRequests.delete(request.requestId);
    clearTimeout(request.timer);
    request.removeAbort();
    if (session.heartbeat !== undefined) clearInterval(session.heartbeat);
    if (code !== undefined) {
      if (session.stream !== undefined) session.stream.reset(code);
      else request.reject(workspaceTransferError(new Error(code)));
    }
    session.scope.abort();
    releaseDeferredTransport(request.nodeId);
  }

  function connectedTransport(nodeId: string, generation: string): TransportSession | undefined {
    const transport = transportsByNode.get(nodeId);
    return transport !== undefined &&
      transport.request.nodeGeneration === generation &&
      transportReady(transport)
      ? transport
      : undefined;
  }

  function scheduleRetry(nodeId: string, generation: string): void {
    if (options.shouldRetryProbe?.(nodeId, generation) !== true || retryDelaysMs.length === 0)
      return;
    const previous = retries.get(nodeId);
    const attempt = previous?.generation === generation ? previous.attempt + 1 : 0;
    const delay = retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)];
    if (delay === undefined) return;
    if (previous?.timer !== undefined) clearTimeout(previous.timer);
    const entry = {
      generation,
      attempt,
      timer: undefined as ReturnType<typeof setTimeout> | undefined
    };
    entry.timer = setTimeout(() => void ensureTransport(nodeId, generation), delay);
    retries.set(nodeId, entry);
  }

  function clearRetry(nodeId: string): void {
    const retry = retries.get(nodeId);
    if (retry?.timer !== undefined) clearTimeout(retry.timer);
    retries.delete(nodeId);
  }

  function releaseTransport(nodeId: string): void {
    clearRetry(nodeId);
    if (
      [...transferRequests.values()].some((request) => request.nodeId === nodeId) ||
      (channelReferences.get(nodeId) ?? 0) > 0
    ) {
      deferredReleaseNodes.add(nodeId);
      return;
    }
    releaseTransportNow(nodeId);
  }

  function releaseDeferredTransport(nodeId: string): void {
    if (
      !deferredReleaseNodes.has(nodeId) ||
      [...transferRequests.values()].some((request) => request.nodeId === nodeId) ||
      (channelReferences.get(nodeId) ?? 0) > 0
    )
      return;
    releaseTransportNow(nodeId);
  }

  function releaseTransportNow(nodeId: string): void {
    deferredReleaseNodes.delete(nodeId);
    clearRetry(nodeId);
    const transport = transportsByNode.get(nodeId);
    if (transport !== undefined) {
      removeTransport(transport, 'DIRECT_TRANSPORT_RELEASED', true);
      transport.request.resolve('RELAY_ONLY');
    }
    for (const request of transportRequests.values())
      if (request.nodeId === nodeId) retireTransportRequest(request);
    options.onProbeResultChange?.();
  }

  function invalidateNode(nodeId: string): void {
    deferredReleaseNodes.delete(nodeId);
    clearRetry(nodeId);
    const transport = transportsByNode.get(nodeId);
    if (transport !== undefined) closeTransport(transport, 'DIRECT_NODE_INVALIDATED');
    for (const request of [...transportRequests.values()])
      if (request.nodeId === nodeId)
        failTransportRequest(request.requestId, 'DIRECT_NODE_INVALIDATED');
  }

  function invalidateNetwork(): void {
    for (const retry of retries.values()) if (retry.timer !== undefined) clearTimeout(retry.timer);
    retries.clear();
    for (const transport of [...transportsBySession.values()])
      closeTransport(transport, 'DIRECT_NETWORK_CHANGED');
    for (const request of [...transportRequests.values()])
      failTransportRequest(request.requestId, 'DIRECT_NETWORK_CHANGED');
  }

  function invalidateControlConnection(): void {
    invalidateNetwork();
  }
  function close(): void {
    deferredReleaseNodes.clear();
    invalidateNetwork();
    for (const request of [...transferRequests.values()])
      failTransferRequest(request.requestId, 'DIRECT_CONNECTION_FAILED');
  }

  return {
    result,
    transportNodeIds: (): string[] => [...transportsByNode.keys()],
    isConnected,
    acquireTerminalTransport: acquireClientTransport,
    acquireDesktopTransport,
    networkInfo,
    probe,
    ensureTransport,
    upload,
    download,
    openFileStream,
    handle,
    invalidateControlConnection,
    invalidateNetwork,
    invalidateNode,
    releaseTransport,
    close
  };
}

interface CandidateStat {
  readonly id?: string;
  readonly type?: string;
  readonly selectedCandidatePairId?: string;
  readonly localCandidateId?: string;
  readonly remoteCandidateId?: string;
  readonly state?: string;
  readonly nominated?: boolean;
  readonly address?: string;
  readonly ip?: string;
  readonly protocol?: string;
  readonly networkType?: string;
}

export function classifySelectedCandidatePair(
  report: Pick<RTCStatsReport, 'forEach'>
): DirectTransportNetworkInfo | undefined {
  const stats = new Map<string, CandidateStat>();
  report.forEach((raw) => {
    const stat = raw as CandidateStat;
    if (typeof stat.id === 'string') stats.set(stat.id, stat);
  });
  const transport = [...stats.values()].find(
    (stat) => stat.type === 'transport' && typeof stat.selectedCandidatePairId === 'string'
  );
  const pair =
    (transport?.selectedCandidatePairId === undefined
      ? undefined
      : stats.get(transport.selectedCandidatePairId)) ??
    [...stats.values()].find(
      (stat) =>
        stat.type === 'candidate-pair' && stat.state === 'succeeded' && stat.nominated === true
    );
  if (pair?.localCandidateId === undefined || pair.remoteCandidateId === undefined)
    return undefined;
  const local = stats.get(pair.localCandidateId);
  const remote = stats.get(pair.remoteCandidateId);
  if (local === undefined || remote === undefined) return undefined;
  const localAddress = local.address ?? local.ip;
  const remoteAddress = remote.address ?? remote.ip;
  const localScope = classifyCandidateAddress(localAddress);
  const remoteScope = classifyCandidateAddress(remoteAddress);
  const interfaceType = classifyInterfaceType(local.networkType);
  const scope =
    remoteScope.scope === 'LOOPBACK'
      ? 'LOOPBACK'
      : interfaceType === 'VPN' || localScope.scope === 'VPN_TUN' || remoteScope.scope === 'VPN_TUN'
        ? 'VPN_TUN'
        : localScope.scope === 'PUBLIC' || remoteScope.scope === 'PUBLIC'
          ? 'PUBLIC'
          : localScope.scope === 'PRIVATE' || remoteScope.scope === 'PRIVATE'
            ? 'PRIVATE'
            : 'UNKNOWN';
  const ipVersion =
    localScope.ipVersion === remoteScope.ipVersion
      ? localScope.ipVersion
      : remoteScope.ipVersion !== 'UNKNOWN'
        ? remoteScope.ipVersion
        : localScope.ipVersion;
  const protocol = (local.protocol ?? remote.protocol)?.toUpperCase();
  return {
    scope,
    ipVersion,
    protocol: protocol === 'UDP' || protocol === 'TCP' ? protocol : 'UNKNOWN',
    interfaceType: scope === 'LOOPBACK' ? 'LOOPBACK' : interfaceType
  };
}

function classifyCandidateAddress(address: string | undefined): {
  readonly scope: DirectTransportNetworkInfo['scope'];
  readonly ipVersion: DirectTransportNetworkInfo['ipVersion'];
} {
  if (address === undefined || address.endsWith('.local'))
    return { scope: 'UNKNOWN', ipVersion: 'UNKNOWN' };
  const ipv4 = address.split('.').map(Number);
  if (
    ipv4.length === 4 &&
    ipv4.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
  ) {
    const [a, b] = ipv4 as [number, number, number, number];
    if (a === 127) return { scope: 'LOOPBACK', ipVersion: 'IPV4' };
    if (a === 198 && (b === 18 || b === 19)) return { scope: 'VPN_TUN', ipVersion: 'IPV4' };
    if (
      a === 10 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    )
      return { scope: 'PRIVATE', ipVersion: 'IPV4' };
    return { scope: 'PUBLIC', ipVersion: 'IPV4' };
  }
  const normalized = address.toLowerCase().split('%')[0] ?? '';
  if (!normalized.includes(':')) return { scope: 'UNKNOWN', ipVersion: 'UNKNOWN' };
  if (normalized === '::1') return { scope: 'LOOPBACK', ipVersion: 'IPV6' };
  if (/^f[cd]/u.test(normalized) || /^fe[89ab]/u.test(normalized))
    return { scope: 'PRIVATE', ipVersion: 'IPV6' };
  return { scope: 'PUBLIC', ipVersion: 'IPV6' };
}

function classifyInterfaceType(
  value: string | undefined
): DirectTransportNetworkInfo['interfaceType'] {
  if (value === 'ethernet') return 'ETHERNET';
  if (value === 'wifi') return 'WIFI';
  if (value === 'cellular') return 'CELLULAR';
  if (value === 'vpn') return 'VPN';
  if (value === 'loopback') return 'LOOPBACK';
  return 'UNKNOWN';
}

function transportReady(transport: TransportSession): boolean {
  return (
    transport.peerConnected &&
    transport.serverOpened &&
    transport.peer.connectionState === 'connected' &&
    transport.streamChannel.readyState === 'open'
  );
}

async function applySignal(peer: RTCPeerConnection, signal: DirectSignal): Promise<void> {
  if (signal.kind === 'CANDIDATE') {
    if (!safeHostCandidate(signal.candidate.candidate))
      throw new Error('DIRECT_CANDIDATE_REJECTED');
    await peer.addIceCandidate(signal.candidate);
  } else if (signal.kind === 'END_OF_CANDIDATES') await peer.addIceCandidate(null);
  else {
    if (!hostOnlySdp(signal.sdp)) throw new Error('DIRECT_CANDIDATE_REJECTED');
    await peer.setRemoteDescription({
      type: signal.kind === 'ANSWER' ? 'answer' : 'offer',
      sdp: signal.sdp
    });
  }
}

function transferredSize(descriptor: DirectTransferDescriptor): number {
  return descriptor.direction === 'DOWNLOAD'
    ? (descriptor.range?.length ?? descriptor.size)
    : descriptor.size;
}
function fingerprint(sdp: string | undefined): string | undefined {
  return sdp?.match(/^a=fingerprint:(sha-256 [A-F0-9:]+)\r?$/imu)?.[1];
}
function safeHostCandidate(candidate: string): boolean {
  return (
    /\styp host(?:\s|$)/u.test(candidate) && (candidate.trim().split(/\s+/u)[4]?.length ?? 0) > 0
  );
}
function hostOnlySdp(sdp: string): boolean {
  return sdp
    .split(/\r?\n/u)
    .filter((line) => line.startsWith('a=candidate:'))
    .every((line) => safeHostCandidate(line.slice(2)));
}
function candidateKey(candidate: string): string | undefined {
  const fields = candidate.trim().split(/\s+/u);
  return fields[1] !== undefined && fields[2] !== undefined && fields[4] !== undefined
    ? `${fields[1]}:${fields[2].toLowerCase()}:${fields[4].toLowerCase()}`
    : undefined;
}
function acceptHostCandidate(candidate: string, accepted: Set<string>): boolean {
  if (!safeHostCandidate(candidate)) return false;
  const key = candidateKey(candidate);
  if (key === undefined || accepted.has(key) || accepted.size >= MAX_HOST_CANDIDATES) return false;
  accepted.add(key);
  return true;
}
function stripIceCandidates(sdp: string | undefined, accepted: Set<string>): string | undefined {
  if (sdp === undefined) return undefined;
  const included = new Set<string>();
  return sdp
    .split(/\r?\n/u)
    .filter((line) => {
      if (!line.startsWith('a=candidate:')) return true;
      const candidate = line.slice(2);
      if (!safeHostCandidate(candidate)) return false;
      const key = candidateKey(candidate);
      if (key === undefined || included.has(key)) return false;
      if (!accepted.has(key) && accepted.size >= MAX_HOST_CANDIDATES) return false;
      accepted.add(key);
      included.add(key);
      return true;
    })
    .join('\r\n');
}
function errorCode(error: unknown): string {
  return error instanceof Error && /^[A-Z][A-Z0-9_]{0,127}$/u.test(error.message)
    ? error.message
    : 'DIRECT_CONNECTION_FAILED';
}

function workspaceTransferError(error: unknown): Error {
  if (!(error instanceof Error)) return new Error('DIRECT_TRANSFER_FAILED');
  return error.message === 'NODE_STREAM_DISCONNECTED' ? new Error('DIRECT_CHANNEL_CLOSED') : error;
}
