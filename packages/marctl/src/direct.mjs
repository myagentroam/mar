import { DirectFallbackError, DirectRejectedError, directControlError } from './direct-errors.mjs';
import { randomUUID } from 'node:crypto';
import { LiveControl, cancelSession, withTimeout, isRecord } from './direct-control.mjs';
import { bindDirectStreamPath } from './direct-stream-path.mjs';
import { openDirectTerminalStream } from './direct-terminal-stream.mjs';

export const DIRECT_PREPARE_TIMEOUT_MS = 5000;
export const DIRECT_SETUP_TIMEOUT_MS = 15000;
export const DIRECT_ICE_TIMEOUT_MS = 3000;
export const DIRECT_HEARTBEAT_MS = 10000;

/** Owns one ICE peer, control socket and stream path; the caller owns the connection lifetime. */
export async function openDirectConnection(options) {
  const {
    client,
    WebSocketClass,
    nodeId,
    timeoutMs = DIRECT_SETUP_TIMEOUT_MS,
    heartbeatMs = DIRECT_HEARTBEAT_MS,
    peerConnectionFactory,
    onPrepared,
    onIceConnected,
    onTransportReady,
    onRejected,
    cleanupNative: cleanupNativeImpl,
    signal
  } = options;
  let { manifest } = options;
  if (manifest === undefined && typeof client.getTerminalManifest !== 'function')
    throw new DirectFallbackError('DIRECT_MANIFEST_UNAVAILABLE');

  let live;
  let peer;
  let streamPath;
  let transportSessionId;
  let closeConnection;
  let transportControlCleanup;
  let transportDisconnectCleanup;
  let transportNegotiationActive = true;
  let preparationError;
  let cleanupNative = cleanupNativeImpl;
  try {
    manifest ??= await client.getTerminalManifest(nodeId);
    if (
      typeof manifest?.nodeGeneration !== 'string' ||
      manifest.nodeGeneration.length < 8 ||
      manifest.terminalDirect?.apiVersion !== 1 ||
      manifest.terminalDirect.transport !== true
    )
      throw new DirectFallbackError('DIRECT_UNSUPPORTED');

    live = new LiveControl(client.openWorkbenchWebSocket(WebSocketClass), timeoutMs);
    await withTimeout(live.openAndResume(), timeoutMs, 'DIRECT_CONTROL_TIMEOUT', signal);

    let dispatchControl;
    let rejectPreparation;
    const earlyTransportErrors = new Map();
    const preparationFailure = new Promise((_, reject) => {
      rejectPreparation = reject;
    });
    void preparationFailure.catch(() => undefined);
    const failPreparation = (error) => {
      preparationError ??= error;
      rejectPreparation(preparationError);
    };
    transportDisconnectCleanup = live.onDisconnect(() =>
      failPreparation(new DirectFallbackError('DIRECT_CONTROL_CLOSED'))
    );
    // Node errors carry a session ID, not necessarily the browser's request ID.
    // Listen before prepare and native initialization, then correlate with prepared.
    transportControlCleanup = live.onControl((message) => {
      if (dispatchControl && transportNegotiationActive) dispatchControl(message);
      else if (
        (message.type === 'direct.error' || message.type === 'direct.closed') &&
        typeof message.directSessionId === 'string'
      ) {
        const error = directControlError(message.code);
        if (transportSessionId === undefined) {
          if (earlyTransportErrors.size >= 16 && !earlyTransportErrors.has(message.directSessionId))
            failPreparation(new DirectRejectedError('DIRECT_CONTROL_MESSAGE_LIMIT'));
          else if (!earlyTransportErrors.has(message.directSessionId))
            earlyTransportErrors.set(message.directSessionId, error);
        } else if (message.directSessionId === transportSessionId) failPreparation(error);
      }
    });
    const transportPrepared = await withTimeout(
      Promise.race([
        live.request(
          {
            type: 'direct.prepare',
            requestId: requestId(),
            nodeId,
            nodeGeneration: manifest.nodeGeneration,
            purpose: 'TRANSPORT'
          },
          (message, request) =>
            message.type === 'direct.prepared' &&
            message.requestId === request.requestId &&
            message.purpose === 'TRANSPORT',
          'DIRECT_TRANSPORT_PREPARE_FAILED'
        ),
        preparationFailure
      ]),
      timeoutMs,
      'DIRECT_TRANSPORT_PREPARE_FAILED',
      signal
    );
    transportSessionId = transportPrepared.directSessionId;
    const earlyError = earlyTransportErrors.get(transportSessionId);
    earlyTransportErrors.clear();
    if (earlyError) throw earlyError;

    const native =
      peerConnectionFactory === undefined ? await import('node-datachannel') : undefined;
    cleanupNative ??= native?.cleanup;
    if (preparationError) throw preparationError;
    const createPeer =
      peerConnectionFactory ?? ((name, options) => new native.PeerConnection(name, options));
    peer = createPeer(`marctl-${transportSessionId}`, { iceServers: [] });
    if (preparationError) throw preparationError;

    // Start negotiation only after both paths finish their control-plane preparation.
    await withTimeout(
      Promise.race([preparationFailure, onPrepared?.()]),
      timeoutMs,
      'DIRECT_SETUP_TIMEOUT',
      signal
    );
    if (signal?.aborted) throw new DirectFallbackError('DIRECT_RACE_CANCELLED');

    const transportReady = new Promise((resolve, reject) => {
      let iceConnected = false;
      let connected = false;
      let serverOpened = false;
      let channelOpened = false;
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        transportNegotiationActive = false;
        if (error === undefined) resolve();
        else reject(error);
      };
      const maybeReady = () => {
        if (connected && serverOpened && channelOpened) finish();
      };
      dispatchControl = (message) => {
        if (!transportNegotiationActive || settled) return;
        if (message.type === 'direct.signal' && message.directSessionId === transportSessionId) {
          try {
            applyRemoteSignal(peer, message.signal);
          } catch (error) {
            finish(
              error instanceof DirectFallbackError
                ? error
                : new DirectFallbackError('DIRECT_SIGNAL_INVALID')
            );
          }
          return;
        }
        if (message.type === 'direct.opened' && message.directSessionId === transportSessionId) {
          serverOpened = true;
          maybeReady();
          return;
        }
        if (
          (message.type === 'direct.error' || message.type === 'direct.closed') &&
          message.directSessionId === transportSessionId
        )
          finish(directControlError(message.code));
      };
      peer.onLocalDescription((sdp, type) => {
        if (!transportNegotiationActive || settled) return;
        if (String(type).toLowerCase() !== 'offer') return;
        let signal;
        try {
          signal = localOfferSignal(sdp);
        } catch (error) {
          finish(error instanceof DirectFallbackError ? error : new DirectFallbackError());
          return;
        }
        if (!live.send({ type: 'direct.signal', directSessionId: transportSessionId, signal }))
          finish(new DirectFallbackError('DIRECT_CONTROL_UNAVAILABLE'));
      });
      peer.onLocalCandidate((candidate, mid) => {
        if (!transportNegotiationActive || settled || typeof candidate !== 'string') return;
        if (candidate === '') {
          if (
            !live.send({
              type: 'direct.signal',
              directSessionId: transportSessionId,
              signal: { kind: 'END_OF_CANDIDATES' }
            })
          )
            finish(new DirectFallbackError('DIRECT_CONTROL_UNAVAILABLE'));
          return;
        }
        if (!safeHostCandidate(candidate)) return;
        if (
          !live.send({
            type: 'direct.signal',
            directSessionId: transportSessionId,
            signal: {
              kind: 'CANDIDATE',
              candidate: { candidate, sdpMid: mid || null, sdpMLineIndex: null }
            }
          })
        )
          finish(new DirectFallbackError('DIRECT_CONTROL_UNAVAILABLE'));
      });
      peer.onIceStateChange((state) => {
        if (!transportNegotiationActive || settled || iceConnected) return;
        const normalizedState = String(state).toLowerCase();
        if (normalizedState !== 'connected' && normalizedState !== 'completed') return;
        iceConnected = true;
        try {
          onIceConnected?.();
        } catch (error) {
          finish(error);
        }
      });
      peer.onStateChange((state) => {
        const normalizedState = String(state).toLowerCase();
        if (!transportNegotiationActive || settled) {
          if (normalizedState === 'failed' || normalizedState === 'closed') {
            if (closeConnection) closeConnection();
            else failPreparation(new DirectFallbackError('DIRECT_CONNECTION_FAILED'));
          }
          return;
        }
        if (normalizedState === 'connected') {
          if (!connected) {
            connected = true;
            if (!live.send({ type: 'direct.connected', directSessionId: transportSessionId }))
              finish(new DirectFallbackError('DIRECT_CONTROL_UNAVAILABLE'));
          }
          maybeReady();
        } else if (normalizedState === 'failed' || normalizedState === 'closed') {
          finish(new DirectFallbackError('DIRECT_CONNECTION_FAILED'));
        }
      });
      try {
        // Negotiate the real stream path up front: the Node confirms this channel, not just ICE.
        const { path, ready } = bindDirectStreamPath(peer, () => {
          if (closeConnection) closeConnection();
          else failPreparation(new DirectFallbackError('DIRECT_STREAM_CHANNEL_CLOSED'));
        });
        streamPath = path;
        void ready.then(() => {
          channelOpened = true;
          maybeReady();
        }, finish);
        if (peer.localDescription?.() == null) peer.setLocalDescription('Offer');
      } catch {
        finish(new DirectFallbackError('DIRECT_OFFER_FAILED'));
      }
    });
    try {
      await withTimeout(
        Promise.race([transportReady, preparationFailure]),
        Math.min(timeoutMs, DIRECT_ICE_TIMEOUT_MS),
        'DIRECT_SETUP_TIMEOUT',
        signal
      );
    } finally {
      transportNegotiationActive = false;
    }
    // Keep observing the peer and control socket until ownership passes to the caller.
    if (onTransportReady)
      await withTimeout(
        Promise.race([preparationFailure, onTransportReady()]),
        timeoutMs,
        'DIRECT_SETUP_TIMEOUT',
        signal
      );
    if (preparationError) throw preparationError;
    transportControlCleanup();
    transportDisconnectCleanup();

    let closed = false;
    const close = (reason = 'CLI_CLOSED') => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      disconnect();
      live.send({ type: 'direct.cancel', directSessionId: transportSessionId, reason });
      live.close();
      streamPath.close();
      peer.close?.();
      cleanupNative?.();
    };
    const unsubscribe = live.onControl((message) => {
      if (
        message.directSessionId === transportSessionId &&
        (message.type === 'direct.error' || message.type === 'direct.closed')
      )
        close();
    });
    const disconnect = live.onDisconnect(() => close());
    const heartbeat = setInterval(() => {
      if (!live.send({ type: 'direct.heartbeat', directSessionId: transportSessionId })) close();
    }, heartbeatMs);
    heartbeat.unref?.();
    closeConnection = close;
    return {
      get closed() {
        return closed;
      },
      close,
      openStreams: async (lifetime) => {
        lifetime.throwIfAborted();
        return {
          get closed() {
            return closed || streamPath.closed;
          },
          close,
          openStream: (request, signal) =>
            openDirectTerminalStream({
              path: streamPath,
              live,
              nodeId,
              nodeGeneration: manifest.nodeGeneration,
              transportSessionId,
              heartbeatMs,
              timeoutMs,
              request,
              signal
            })
        };
      }
    };
  } catch (caughtError) {
    transportNegotiationActive = false;
    const error = preparationError ?? caughtError;
    transportControlCleanup?.();
    transportDisconnectCleanup?.();
    if (error instanceof DirectRejectedError) onRejected?.(error);
    streamPath?.close();
    if (transportSessionId !== undefined)
      await cancelSession(live, 'direct.cancel', transportSessionId);
    live?.close();
    peer?.close?.();
    cleanupNative?.();
    if (error instanceof DirectRejectedError || error instanceof DirectFallbackError) throw error;
    throw new DirectFallbackError(errorCode(error));
  }
}

function requestId() {
  return randomUUID().replaceAll('-', '');
}

function localOfferSignal(sdp) {
  const fingerprint = extractFingerprint(sdp);
  if (fingerprint === undefined) throw new DirectFallbackError('DIRECT_FINGERPRINT_INVALID');
  return { kind: 'OFFER', sdp: stripHostCandidates(sdp), fingerprint };
}

function applyRemoteSignal(peer, signal) {
  if (signal.kind === 'CANDIDATE') {
    if (
      !isRecord(signal.candidate) ||
      typeof signal.candidate.candidate !== 'string' ||
      !safeHostCandidate(signal.candidate.candidate)
    )
      throw new DirectFallbackError('DIRECT_CANDIDATE_REJECTED');
    peer.addRemoteCandidate(
      signal.candidate.candidate,
      signal.candidate.sdpMid ?? String(signal.candidate.sdpMLineIndex ?? 0)
    );
    return;
  }
  if (signal.kind === 'END_OF_CANDIDATES') return;
  if (
    !hostOnlySdp(signal.sdp) ||
    !fingerprintMatches(signal.sdp, signal.fingerprint) ||
    signal.kind !== 'ANSWER'
  )
    throw new DirectFallbackError('DIRECT_FINGERPRINT_INVALID');
  peer.setRemoteDescription(signal.sdp, 'Answer');
}

function extractFingerprint(sdp) {
  if (typeof sdp !== 'string') return undefined;
  const match = sdp.match(/^a=fingerprint:sha-256 ([A-F0-9:]+)\r?$/imu);
  if (match === null) return undefined;
  const value = match[1].toUpperCase();
  return /^([A-F0-9]{2}:){31}[A-F0-9]{2}$/u.test(value) ? `sha-256 ${value}` : undefined;
}

function safeHostCandidate(candidate) {
  return typeof candidate === 'string' && /\styp host(?:\s|$)/u.test(candidate);
}

function hostOnlySdp(sdp) {
  if (typeof sdp !== 'string') return false;
  return sdp
    .split(/\r?\n/u)
    .filter((line) => line.startsWith('a=candidate:'))
    .every((line) => safeHostCandidate(line.slice(2)));
}

function stripHostCandidates(sdp) {
  if (typeof sdp !== 'string') throw new DirectFallbackError('DIRECT_SDP_INVALID');
  return sdp
    .split(/\r?\n/u)
    .filter((line) => !line.startsWith('a=candidate:') || safeHostCandidate(line.slice(2)))
    .join('\r\n');
}

function fingerprintMatches(sdp, fingerprint) {
  return extractFingerprint(sdp) === normalizeFingerprint(fingerprint);
}

function normalizeFingerprint(value) {
  if (typeof value !== 'string') return undefined;
  const match = /^sha-256 ([A-F0-9:]+)$/iu.exec(value);
  if (match === null) return undefined;
  const normalized = match[1].toUpperCase();
  return /^([A-F0-9]{2}:){31}[A-F0-9]{2}$/u.test(normalized) ? `sha-256 ${normalized}` : undefined;
}

function errorCode(error) {
  return error instanceof Error && /^[A-Z][A-Z0-9_]{0,127}$/u.test(error.message)
    ? error.message
    : 'DIRECT_CONNECTION_FAILED';
}
