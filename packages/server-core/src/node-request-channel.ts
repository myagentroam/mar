import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import {
  createEnvelope,
  encodeFileRelayEnvelope,
  FILE_RELAY_MAX_FRAME_BYTES,
  FILE_RELAY_MAX_PENDING,
  isFileRelayOperation,
  NODE_IDLE_UPGRADE_REQUESTER,
  restoreFileRelayBody,
  nodeResponseErrorPayloadSchema,
  publicErrorMessage,
  type NodeEnvelope
} from '@myagentroam/protocol';
import type { AutomationDispatch } from '@myagentroam/protocol';
import { safePublicError } from './http-errors.js';
import type { UserNodeAuthorization } from './node-access-contracts.js';
import { NodeRequestAdmissionError, NodeRequestError } from './node-request-error.js';

type RequestObserver = (
  phase: 'requested' | 'completed' | 'failed',
  requestId: string,
  errorCode?: string
) => void;
function fileOperationFor(operation: string, data: unknown) {
  return isFileRelayOperation(operation, data) ? operation : undefined;
}

interface PendingRequest {
  readonly nodeId: string;
  readonly fileSocket?: WebSocket;
  readonly fileOperation?: ReturnType<typeof fileOperationFor>;
  readonly operation: string;
  readonly startedAt: number;
  readonly timer: NodeJS.Timeout;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly observe?: RequestObserver;
  readonly cleanupAbort?: () => void;
}

/** Transport only. Callers must authorize the fixed operation before dispatch. */
export class NodeRequestChannel {
  private readonly pending = new Map<string, PendingRequest>();
  private closed = false;
  constructor(
    private readonly socketFor: (nodeId: string) => WebSocket | undefined,
    private readonly log: (event: string, fields: Record<string, unknown>) => void = () =>
      undefined,
    private readonly recordTraffic?: (bytes: number) => void,
    private readonly fileSocketFor?: (nodeId: string) => WebSocket | undefined,
    private readonly status?: import('./system-status/system-status-sink.js').SystemStatusSink
  ) {}

  request(
    nodeId: string,
    operation: string,
    data: unknown,
    user: UserNodeAuthorization,
    timeoutMs = 15_000,
    observe?: RequestObserver,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new NodeRequestAdmissionError('NODE_CONTROL_CLOSED'));
    const modelResourceCapability =
      operation === 'model.resource.read' &&
      user.userId === 0 &&
      user.sessionHash === 'model-resource';
    if (
      !modelResourceCapability &&
      (!Number.isSafeInteger(user.userId) || user.userId <= 0 || user.sessionHash.length === 0)
    )
      return Promise.reject(new NodeRequestAdmissionError('USER_AUTHORIZATION_REQUIRED'));
    return this.sendRequest(nodeId, operation, data, user, timeoutMs, observe, signal);
  }

  dispatchAutomation(
    nodeId: string,
    socket: WebSocket,
    data: AutomationDispatch,
    signal: AbortSignal
  ) {
    return this.sendRequest(
      nodeId,
      'automation.execution.dispatch',
      data,
      { userId: 0, sessionHash: 'automation-execution' },
      40_000,
      undefined,
      signal,
      socket
    );
  }

  fenceAutomation(nodeId: string, socket: WebSocket, executionId: string) {
    return this.sendRequest(
      nodeId,
      'automation.execution.fence',
      { executionId },
      { userId: 0, sessionHash: 'automation-execution' },
      8_000,
      undefined,
      undefined,
      socket
    );
  }

  pinAutomationSession(
    nodeId: string,
    socket: WebSocket,
    data: import('@myagentroam/protocol').AutomationSessionPinRequest
  ) {
    return this.sendRequest(
      nodeId,
      'automation.session.pin',
      data,
      { userId: 0, sessionHash: 'automation-execution' },
      18_000,
      undefined,
      undefined,
      socket
    );
  }

  requestNotificationAttention(
    nodeId: string,
    data: import('@myagentroam/protocol').NotificationAttentionRequest
  ): Promise<unknown> {
    return this.sendRequest(
      nodeId,
      'notification.attention.pending',
      data,
      { userId: 0, sessionHash: 'notification-attention' },
      5_000
    );
  }

  /**
   * Server-authored idle upgrade dispatch. The policy owner holds the attempt and the
   * caller verified this connection's fresh idle-only capability; no user may supply it.
   */
  requestNodeIdleUpgrade(
    nodeId: string,
    data: {
      readonly targetVersion: string;
      readonly attemptId: string;
      readonly npmRegistry?: string;
    },
    /** Connection verified by the policy owner; a swap before send aborts locally. */
    expectedSocket: WebSocket,
    observe?: RequestObserver
  ): Promise<unknown> {
    return this.sendRequest(
      nodeId,
      'node.upgrade.request',
      { ...data, idleOnly: true },
      NODE_IDLE_UPGRADE_REQUESTER,
      15_000,
      observe,
      undefined,
      expectedSocket
    );
  }

  private sendRequest(
    nodeId: string,
    operation: string,
    data: unknown,
    user: UserNodeAuthorization,
    timeoutMs: number,
    observe?: RequestObserver,
    signal?: AbortSignal,
    expectedSocket?: WebSocket
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new NodeRequestAdmissionError('NODE_CONTROL_CLOSED'));
    const fileOperation = fileOperationFor(operation, data);
    const socket =
      fileOperation === undefined ? this.socketFor(nodeId) : this.fileSocketFor?.(nodeId);
    if (socket === undefined || socket.readyState !== socket.OPEN)
      return Promise.reject(
        new NodeRequestAdmissionError(fileOperation ? 'FILE_RELAY_UNAVAILABLE' : 'NODE_OFFLINE')
      );
    // The target was computed for a specific authenticated connection; never send it
    // to a replacement socket that may run a different version.
    if (expectedSocket !== undefined && socket !== expectedSocket)
      return Promise.reject(new NodeRequestAdmissionError('NODE_CONNECTION_CHANGED'));
    if (
      fileOperation &&
      ([...this.pending.values()].filter((entry) => entry.fileSocket === socket).length >=
        FILE_RELAY_MAX_PENDING ||
        socket.bufferedAmount >= FILE_RELAY_MAX_PENDING * FILE_RELAY_MAX_FRAME_BYTES)
    )
      return Promise.reject(new NodeRequestAdmissionError('FILE_RELAY_BUSY'));
    const id = randomUUID();
    const issuedAt = Date.now();
    const startedAt = performance.now();
    return new Promise((resolve, reject) => {
      const cancel = () => {
        if (
          (operation === 'agent.network' || operation === 'automation.execution.dispatch') &&
          this.pending.has(id) &&
          socket.readyState === socket.OPEN
        ) {
          try {
            socket.send(JSON.stringify(createEnvelope('node.request.cancel', { requestId: id })));
          } catch {
            /* Connection is gone. */
          }
        }
      };
      const onAbort = () => {
        cancel();
        this.fail(id, new Error('NODE_REQUEST_CANCELLED'), true);
      };
      const timer = setTimeout(() => {
        cancel();
        this.fail(
          id,
          new NodeRequestError(
            { error: 'NODE_REQUEST_TIMEOUT', message: publicErrorMessage('NODE_REQUEST_TIMEOUT') },
            id
          )
        );
      }, timeoutMs);
      this.pending.set(id, {
        nodeId,
        operation,
        ...(fileOperation === undefined ? {} : { fileSocket: socket, fileOperation }),
        startedAt,
        timer,
        resolve,
        reject,
        ...(observe === undefined ? {} : { observe }),
        ...(signal === undefined
          ? {}
          : { cleanupAbort: () => signal.removeEventListener('abort', onAbort) })
      });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        observe?.('requested', id);
        const envelope = createEnvelope(
          'node.request',
          {
            operation,
            data,
            userAuthorization: {
              userId: user.userId,
              sessionHash: user.sessionHash,
              ...(user.marctlCaller === undefined ? {} : { marctlCaller: user.marctlCaller }),
              ...(user.preparedExecution === undefined
                ? {}
                : { preparedExecution: user.preparedExecution }),
              nodeId,
              operation,
              requestId: id,
              issuedAt,
              expiresAt: issuedAt + Math.min(timeoutMs, 15_000)
            }
          },
          { id }
        );
        if (fileOperation === undefined) {
          const serialized = JSON.stringify(envelope);
          this.recordTraffic?.(Buffer.byteLength(serialized));
          socket.send(serialized);
        } else {
          const frame = encodeFileRelayEnvelope(envelope, fileOperation);
          this.recordTraffic?.(frame.byteLength);
          socket.send(frame, (error) => {
            if (error) this.fail(id, new Error('FILE_RELAY_UNAVAILABLE'));
          });
        }
      } catch (error) {
        this.fail(id, error instanceof Error ? error : new Error('NODE_SEND_FAILED'));
      }
    });
  }

  resolve(
    nodeId: string,
    envelope: NodeEnvelope,
    file?: { socket: WebSocket; bytes: Uint8Array; declaredLength: unknown }
  ): void {
    if (envelope.type !== 'node.response' || envelope.replyTo === undefined) return;
    const id = envelope.replyTo;
    const pending = this.pending.get(id);
    if (pending === undefined || pending.nodeId !== nodeId || pending.fileSocket !== file?.socket)
      return;
    if (file && pending.fileOperation)
      restoreFileRelayBody(envelope, pending.fileOperation, file.bytes, file.declaredLength);
    const payload = envelope.payload;
    // A success result is not an error extension: mixed replies do not prove Node rejected the operation.
    if (
      typeof payload !== 'object' ||
      payload === null ||
      Array.isArray(payload) ||
      ('error' in payload && ('result' in payload || typeof payload.error !== 'string'))
    ) {
      this.fail(
        id,
        new NodeRequestError(
          { error: 'MESSAGE_INVALID', message: publicErrorMessage('MESSAGE_INVALID') },
          id
        )
      );
      return;
    }
    if ('error' in payload) {
      const parsed = nodeResponseErrorPayloadSchema.safeParse(payload);
      const failure = parsed.success
        ? parsed.data
        : { error: 'MESSAGE_INVALID', message: publicErrorMessage('MESSAGE_INVALID') };
      this.fail(id, new NodeRequestError(failure, id, parsed.success ? 'node' : 'transport'));
      return;
    }
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.cleanupAbort?.();
    try {
      const durationMs = Math.round(performance.now() - pending.startedAt);
      this.observeResult(pending, durationMs);
      if (durationMs >= 250)
        this.log('node.relay.request.completed', {
          nodeId,
          operation: pending.operation,
          requestId: id,
          durationMs
        });
      pending.observe?.('completed', id);
      pending.resolve('result' in payload ? payload.result : undefined);
    } catch {
      pending.reject(
        new NodeRequestError(
          { error: 'INTERNAL_ERROR', message: publicErrorMessage('INTERNAL_ERROR') },
          id
        )
      );
    }
  }

  private observeResult(pending: PendingRequest, ms: number, error?: NodeRequestError) {
    if (!this.status) return;
    const op = pending.operation;
    if (op.startsWith('automation.') || op.startsWith('prompt-completion.')) return;
    const key =
      op === 'session.start'
        ? 'sessionStart'
        : op === 'conversation.runtime.create'
          ? 'conversationCreate'
          : op === 'session.message'
            ? 'sessionMessage'
            : op === 'conversation.runtime.message'
              ? 'conversationMessage'
              : 'relay';
    if (!error || (key === 'relay' && error.source === 'node'))
      this.status.record(key, 'success', undefined, ms);
    else if (error.source === 'transport')
      this.status.record(
        key,
        'failure',
        error.code === 'NODE_REQUEST_TIMEOUT' ? 'timeout' : 'transport',
        ms
      );
    else if (error.code === 'INTERNAL_ERROR' || error.code === 'DATABASE_ERROR')
      this.status.record(key, 'failure', 'system', ms);
    else this.status.record(key, 'unknown', 'rejected');
  }
  private fail(id: string, error: Error, cancelled = false): void {
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.cleanupAbort?.();
    const failure = safePublicError(error);
    const correlated =
      error instanceof NodeRequestError
        ? error
        : new NodeRequestError(
            {
              error: failure.code,
              message: failure.message,
              ...(failure.details === undefined ? {} : { details: failure.details }),
              ...(failure.parameters === undefined ? {} : { parameters: failure.parameters })
            },
            id
          );
    try {
      if (!cancelled)
        this.observeResult(pending, Math.round(performance.now() - pending.startedAt), correlated);
      const code = failure.code;
      this.log('node.relay.request.failed', {
        nodeId: pending.nodeId,
        operation: pending.operation,
        requestId: id,
        durationMs: Math.round(performance.now() - pending.startedAt),
        error: code
      });
      pending.observe?.('failed', id, code);
    } catch {
      // Observability failures must not leave requests pending or interrupt cleanup.
    } finally {
      pending.reject(correlated);
    }
  }

  rejectNode(nodeId: string, error: Error): void {
    for (const [id, pending] of this.pending) {
      if (pending.nodeId === nodeId) this.fail(id, error);
    }
  }

  rejectFileSocket(socket: WebSocket): void {
    for (const [id, pending] of this.pending)
      if (pending.fileSocket === socket) this.fail(id, new Error('FILE_RELAY_UNAVAILABLE'));
  }

  close(): void {
    this.closed = true;
    for (const id of this.pending.keys()) this.fail(id, new Error('NODE_CONTROL_CLOSED'));
  }
}
