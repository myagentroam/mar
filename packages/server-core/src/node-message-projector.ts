import type { WebSocket } from 'ws';
import {
  memoryReadySchema,
  type MemoryReady,
  conversationDirectoryChangeSchema,
  type ConversationDirectoryChange,
  sessionGroupChangedSchema,
  type SessionGroupChanged
} from '@myagentroam/protocol';
import { watchEventSchema, workbenchEventSchema, type NodeEnvelope } from '@myagentroam/protocol';
import type { RelayedWorkbenchEvent, WorkbenchRelayService } from './workbench-relay-service.js';

export interface NodeMessageConsumers {
  readonly memoryReady?: ((nodeId: string, payload: MemoryReady) => Promise<void>) | undefined;
  readonly memoryRecall?: ((nodeId: string, payload: unknown) => Promise<unknown>) | undefined;
  readonly notification: (nodeId: string, payload: unknown) => Promise<boolean>;
  readonly conversationChange: (
    nodeId: string,
    change: ConversationDirectoryChange
  ) => Promise<unknown>;
  readonly conversationActivity: (nodeId: string, payload: unknown) => Promise<boolean>;
  readonly recentRuns: (nodeId: string, payload: unknown) => Promise<boolean>;
  readonly sessionGroupChanged: (change: SessionGroupChanged) => Promise<void>;
}

interface NodeMessageProjectorOptions extends NodeMessageConsumers {
  readonly relay: WorkbenchRelayService;
  readonly send: (socket: WebSocket, type: string, payload: unknown, replyTo?: string) => void;
  readonly sendInvalid: (socket: WebSocket, replyTo?: string) => void;
  readonly sendWatchEvent?: (
    connectionId: string,
    message: object
  ) => Promise<'delivered' | 'unavailable' | 'authorization-revoked'>;
  readonly log?: (event: string, fields: Record<string, unknown>) => void;
}

const PROJECTED_TYPES = new Set([
  'workbench.event',
  'watch.event',
  'approval.request',
  'session.external-id',
  'recent-runs',
  'conversation.memory.ready',
  'conversation.memory.recall',
  'conversation.change',
  'session.group.changed'
]);

/** Orders Node projections and drains their database work. */
export class NodeMessageProjector {
  private readonly sessionProjectionTails = new Map<string, Promise<void>>();
  private readonly detachedProjections = new Set<Promise<void>>();

  constructor(private readonly options: NodeMessageProjectorOptions) {}

  /** Orders classification-bearing projections without blocking other Node traffic. */
  enqueueSessionProjection(nodeId: string, project: () => Promise<unknown>): Promise<void> {
    return this.enqueue(this.sessionProjectionTails, nodeId, project);
  }

  private enqueue(
    tails: Map<string, Promise<void>>,
    nodeId: string,
    project: () => Promise<unknown>
  ): Promise<void> {
    const run = async () => {
      await project();
    };
    const previous = tails.get(nodeId);
    const current = previous === undefined ? run() : previous.then(run);
    const settled = current.catch(() => undefined);
    tails.set(nodeId, settled);
    void settled.then(() => {
      if (tails.get(nodeId) === settled) tails.delete(nodeId);
    });
    return current;
  }

  /** Drain admitted database projections before their storage owner closes. */
  async drain(): Promise<void> {
    await Promise.all([...this.sessionProjectionTails.values(), ...this.detachedProjections]);
  }

  private trackDetachedProjection(task: Promise<unknown>): void {
    const settled = task.then(
      () => undefined,
      () => undefined
    );
    this.detachedProjections.add(settled);
    void settled.then(() => this.detachedProjections.delete(settled));
  }

  handles(type: string): boolean {
    return PROJECTED_TYPES.has(type);
  }

  project(nodeId: string, socket: WebSocket, envelope: NodeEnvelope): void {
    switch (envelope.type) {
      case 'conversation.memory.recall': {
        const task =
          this.options.memoryRecall?.(nodeId, envelope.payload) ??
          Promise.reject(new Error('MEMORY_DISABLED'));
        this.trackDetachedProjection(
          task.then(
            (value) => this.options.send(socket, 'conversation.memory.result', value, envelope.id),
            () =>
              this.options.send(
                socket,
                'conversation.memory.result',
                { unavailable: true },
                envelope.id
              )
          )
        );
        return;
      }
      case 'conversation.memory.ready': {
        const parsed = memoryReadySchema.safeParse(envelope.payload);
        if (!parsed.success || !this.options.memoryReady) {
          this.options.sendInvalid(socket, envelope.id);
          return;
        }
        const { conversationId, version } = parsed.data;
        this.trackDetachedProjection(
          this.options.memoryReady(nodeId, parsed.data).then(
            () =>
              this.options.send(
                socket,
                'conversation.ack',
                { conversationId, version },
                envelope.id
              ),
            () =>
              this.options.log?.('conversation.memory.commit.failed', {
                nodeId,
                conversationId,
                version
              })
          )
        );
        return;
      }
      case 'conversation.change': {
        const parsed = conversationDirectoryChangeSchema.safeParse(envelope.payload);
        if (!parsed.success) {
          this.options.sendInvalid(socket, envelope.id);
          return;
        }
        const { conversationId, version } = parsed.data;
        this.trackDetachedProjection(
          this.options.conversationChange(nodeId, parsed.data).then(
            () =>
              this.options.send(
                socket,
                'conversation.ack',
                { conversationId, version },
                envelope.id
              ),
            () =>
              this.options.log?.('conversation.directory.commit.failed', {
                nodeId,
                conversationId,
                version
              })
          )
        );
        return;
      }
      case 'session.group.changed': {
        const parsed = sessionGroupChangedSchema.safeParse(envelope.payload);
        if (!parsed.success || parsed.data.nodeId !== nodeId) {
          this.options.sendInvalid(socket, envelope.id);
          return;
        }
        void this.enqueueSessionProjection(nodeId, () =>
          this.options.sessionGroupChanged(parsed.data)
        ).then(
          () => this.options.send(socket, 'session.group.ack', parsed.data, envelope.id),
          () => socket.close(1011, 'SESSION_GROUP_PROJECTION_FAILED')
        );
        return;
      }
      case 'workbench.event':
        this.workbenchEvent(nodeId, socket, envelope);
        return;
      case 'watch.event':
        this.watchEvent(nodeId, socket, envelope);
        return;
      case 'approval.request':
        this.approval(socket, envelope);
        return;
      case 'session.external-id':
        this.externalSessionId(socket, envelope);
        return;
      case 'recent-runs':
        void this.enqueueSessionProjection(nodeId, async () =>
          this.options.recentRuns(nodeId, envelope.payload)
        ).catch(() => false);
    }
  }

  private watchEvent(nodeId: string, socket: WebSocket, envelope: NodeEnvelope): void {
    const parsed = watchEventSchema.safeParse(envelope.payload);
    if (!parsed.success || parsed.data.nodeId !== nodeId) {
      this.options.sendInvalid(socket, envelope.id);
      return;
    }
    const task = (
      this.options.sendWatchEvent?.(parsed.data.workbenchConnectionId, parsed.data) ??
      Promise.resolve('unavailable')
    ).catch(() => 'unavailable' as const);
    // Closing the relay removes routes, but any authorization it started still has to settle.
    this.trackDetachedProjection(task);
    void task.then((delivery) => {
      if (parsed.data.type === 'watch.failed')
        this.options.log?.('workbench.watch.failed.relayed', {
          nodeId,
          workspaceId: parsed.data.workspaceId,
          ...(parsed.data.sessionId === undefined ? {} : { sessionId: parsed.data.sessionId }),
          workbenchConnectionId: parsed.data.workbenchConnectionId,
          watchId: parsed.data.watchId,
          watchType: parsed.data.watchType,
          code: parsed.data.code,
          delivery
        });
      this.options.send(socket, 'ack', { type: 'watch.event', delivery }, envelope.id);
    });
  }

  workbenchEvent(nodeId: string, socket: WebSocket, envelope: NodeEnvelope): void {
    const parsed = workbenchEventSchema.safeParse(envelope.payload);
    if (!parsed.success) {
      this.options.sendInvalid(socket, envelope.id);
      return;
    }
    const event: RelayedWorkbenchEvent = { nodeId, ...parsed.data };
    this.options.send(
      socket,
      'ack',
      { type: 'workbench.event', sequence: event.sequence },
      envelope.id
    );
    if (
      event.category === 'conversation' &&
      record(event.payload) &&
      record(event.payload.event) &&
      event.payload.event.eventType === 'notification'
    ) {
      const payload = event.payload.event.payload;
      void this.enqueueSessionProjection(nodeId, async () =>
        this.options.notification(nodeId, payload)
      ).catch(() => false);
      return;
    }
    if (
      event.category === 'conversation' &&
      record(event.payload) &&
      event.payload.kind === 'notification' &&
      record(event.payload.event) &&
      event.payload.event.eventType === 'notification'
    ) {
      const payload = event.payload.event.payload;
      void this.enqueueSessionProjection(nodeId, async () =>
        this.options.notification(nodeId, payload)
      ).catch(() => false);
      return;
    }
    if (
      event.category === 'conversation' &&
      record(event.payload) &&
      event.payload.kind === 'activity'
    ) {
      const projection = { ...event.payload };
      delete projection.kind;
      this.trackDetachedProjection(this.options.conversationActivity(nodeId, projection));
      return;
    }
    this.options.relay.publish(event);
  }

  private approval(socket: WebSocket, envelope: NodeEnvelope): void {
    const payload = envelope.payload as {
      runId?: unknown;
      approvalId?: unknown;
      expiresAt?: unknown;
    };
    if (
      typeof payload.runId !== 'string' ||
      (payload.approvalId !== undefined && typeof payload.approvalId !== 'string') ||
      !Number.isSafeInteger(payload.expiresAt)
    )
      return this.options.sendInvalid(socket, envelope.id);
    this.options.send(
      socket,
      'ack',
      { type: 'approval.request', approvalId: payload.approvalId },
      envelope.id
    );
  }

  private externalSessionId(socket: WebSocket, envelope: NodeEnvelope): void {
    const payload = envelope.payload as { sessionId?: unknown; externalSessionId?: unknown };
    if (typeof payload.sessionId !== 'string' || typeof payload.externalSessionId !== 'string')
      return this.options.sendInvalid(socket, envelope.id);
    this.options.send(socket, 'ack', { type: 'session.external-id' }, envelope.id);
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
