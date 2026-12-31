import { assertGrantCurrent, isDirectoryGrant } from './collaboration-grant.js';
import {
  eventId,
  eventPrompt,
  type WorkEvent,
  type AssistantBinding
} from './personal-agent-notification.js';
import { matchesNodeOperation, type NodeOperationScope } from './node-access-contracts.js';
import type { InboundChannel } from './inbound-channel.js';
import type { Pool } from 'mysql2/promise';
import { serializeComposerTag } from '@myagentroam/protocol';
import type {
  PersonalAgentRequest,
  WorkApprovalRegistration,
  WorkOrigin,
  WorkWake,
  NotificationAttentionRequest
} from '@myagentroam/protocol';
import { safeErrorCode } from './http-errors.js';
import { WorkSubscriptions, type Subscription } from './work-subscriptions.js';
import type { ConversationContextDependencies } from './conversation-context.js';

type Target = {
  origin: WorkOrigin;
  workspaceId: string;
  sessionId?: string;
  clientMessageId: string;
  reason?: string;
  started?: boolean;
  turnId?: string;
  approvalId?: string;
  runId?: string;
};
type Read = (host: string, request: PersonalAgentRequest) => Promise<unknown>;
const sameOrigin = (a: WorkOrigin, b: Omit<WorkOrigin, 'messageId'>) =>
  a.sourceWorkspace === b.sourceWorkspace &&
  a.userId === b.userId &&
  a.sourceNode === b.sourceNode &&
  a.conversationId === b.conversationId &&
  a.revision === b.revision;
const identity = (producer: string, t: Target) => [
  t.approvalId ? 'pa.approval' : 'pa.completion',
  ...(t.origin.sourceWorkspace
    ? ['workspace', t.origin.sourceNode, t.origin.sourceWorkspace, t.origin.conversationId]
    : []),
  // PA revisions were account-unique. Preserve in-flight keys; directory epochs are local.
  ...(isDirectoryGrant(t.origin.revision) ? [t.origin.sourceNode, t.origin.conversationId] : []),
  t.origin.revision,
  producer,
  t.workspaceId,
  t.sessionId ?? null,
  t.clientMessageId,
  t.approvalId ?? null,
  t.runId ?? null
];
function context(row: Pick<Subscription, 'context'>) {
  return row.context as Target;
}
const actor = (origin: WorkOrigin) => ({
  userId: origin.userId,
  revision: origin.revision,
  conversationId: origin.conversationId,
  source: 'MANUAL' as const
});
/** A registration alone is not a confirmed watch. Consumed rows are never active. */
type WatchBinding = {
  notifyId: string;
  expiresAt: number;
  bound: boolean;
  settled?: boolean;
};
export function watchReceipt(binding: WatchBinding) {
  return {
    subscriptionId: binding.notifyId,
    expiresAt: binding.expiresAt,
    bound: binding.bound && !binding.settled,
    ...(binding.settled ? { settled: true } : {})
  };
}

interface EventAccess {
  binding(userId: number, checkAccess?: boolean): Promise<AssistantBinding | undefined>;
  authorized(event: WorkEvent): Promise<boolean>;
  pending(nodeId: string, request: NotificationAttentionRequest): Promise<boolean | undefined>;
  report(): void;
}
type Entry = {
  event: WorkEvent;
  ready: boolean;
  delay: number;
  timer?: ReturnType<typeof setTimeout>;
};
type Lane = {
  target: AssistantBinding;
  entries: Map<string, Entry>;
  running: boolean;
  idle: boolean;
};

/** Source-bound receipts and independent PA-only global events. Subscription storage never sees model input or work output. */
export class PersonalAgentWake {
  readonly subscriptions: WorkSubscriptions;
  constructor(
    pool: Pool,
    private readonly channels: Pick<InboundChannel, 'submit'>,
    private readonly revision: ConversationContextDependencies['collaborationRevision'],
    private readonly read: Read,
    private readonly access?: EventAccess,
    private readonly workspace?: {
      read(origin: WorkOrigin, command: PersonalAgentRequest['command']): Promise<unknown>;
      deliver(origin: WorkOrigin, id: string, prompt: string): Promise<void>;
    }
  ) {
    const receive = (row: Subscription) => this.receive(row);
    this.subscriptions = new WorkSubscriptions(pool, {
      'session.completion': receive,
      'pa.completion': receive,
      'pa.approval': receive
    });
  }
  async register(producer: string, target: Target) {
    const { origin } = target;
    return this.subscriptions.register({
      userId: origin.userId,
      producer,
      receiver: origin.sourceWorkspace ? 'session.completion' : 'pa.completion',
      ...(origin.sourceWorkspace
        ? {}
        : {
            assertCurrent: (db: import('mysql2/promise').PoolConnection) =>
              assertGrantCurrent(db, origin)
          }),
      identity: identity(producer, target),
      matches: (row) => {
        const saved = context(row);
        if (
          !sameOrigin(saved.origin, origin) ||
          saved.workspaceId !== target.workspaceId ||
          saved.clientMessageId !== target.clientMessageId
        )
          return false;
        if (!saved.sessionId && target.sessionId) throw new Error('MESSAGE_INPUT_NOT_CONFIRMED');
        return !target.sessionId && saved.started === true;
      },
      context: target
    });
  }
  async bind(binding: WatchBinding, producer: string, target: Target) {
    const { settled } = await this.subscriptions.bind(
      binding.notifyId,
      target,
      identity(producer, target)
    );
    return watchReceipt({ ...binding, bound: true, settled });
  }
  async approval(producer: string, registration: WorkApprovalRegistration) {
    const { origin, expiresAt, ...address } = registration;
    if (
      origin.sourceWorkspace ||
      expiresAt <= Date.now() ||
      (await this.revision?.(origin.userId, {
        nodeId: origin.sourceNode,
        conversationId: origin.conversationId
      })) !== origin.revision
    )
      return {};
    const target = { origin, ...address };
    const key = identity(producer, target);
    const result = await this.subscriptions.register({
      userId: origin.userId,
      producer,
      receiver: 'pa.approval',
      assertCurrent: (db) => assertGrantCurrent(db, origin),
      context: target,
      identity: key,
      expiresAt
    });
    if (!result.bound) await this.subscriptions.bind(result.notifyId, target, key);
    return { notifyId: result.notifyId };
  }
  async receiptTarget(origin: Omit<WorkOrigin, 'messageId'>, id: string) {
    const row = await this.subscriptions.receipt(origin.userId, id);
    if (!row || !['pa.completion', 'pa.approval'].includes(row.receiver)) return;
    const target = context(row);
    if (!sameOrigin(target.origin, origin)) return;
    return { nodeId: row.producer, workspaceId: target.workspaceId };
  }
  private async active(origin: WorkOrigin) {
    return (
      await this.subscriptions.list(
        origin.userId,
        origin.sourceWorkspace ? 'session.completion' : 'pa.completion'
      )
    ).filter((row) => sameOrigin(context(row).origin, origin));
  }
  async list(origin: WorkOrigin, workspaces: (node: string) => Promise<readonly { id: string }[]>) {
    const rows = await this.active(origin);
    const visible = new Map<string, Set<string>>();
    for (const row of rows)
      if (!visible.has(row.producer))
        visible.set(row.producer, new Set((await workspaces(row.producer)).map((item) => item.id)));
    return {
      subscriptions: rows.map((row) => {
        const { workspaceId, sessionId, clientMessageId } = context(row);
        return {
          ...watchReceipt({
            notifyId: row.id,
            bound: row.bound === 1,
            expiresAt: Number(row.expires_at)
          }),
          ...(visible.get(row.producer)?.has(workspaceId)
            ? { nodeId: row.producer, workspaceId, sessionId, clientMessageId }
            : {})
        };
      })
    };
  }
  async cancel(
    origin: WorkOrigin,
    subscriptionId: string,
    detach: (
      node: string,
      sessionId: string,
      workspaceId: string,
      expiresAt: number
    ) => Promise<unknown>
  ) {
    const row = (await this.active(origin)).find((r) => r.id === subscriptionId);
    if (!row || !(await this.subscriptions.cancel(origin.userId, row.id)))
      throw new Error('SUBSCRIPTION_NOT_CANCELLABLE');
    const { sessionId, workspaceId } = context(row);
    // Cancellation is authoritative here. An offline producer drops stale listeners at expiry.
    if (sessionId)
      await detach(row.producer, sessionId, workspaceId, Number(row.expires_at)).catch(
        () => undefined
      );
    return { cancelled: true, subscriptionId };
  }
  async receive(row: Pick<Subscription, 'context' | 'producer' | 'id' | 'expires_at'>) {
    const target = context(row);
    const { origin, workspaceId, sessionId, clientMessageId, approvalId, runId } = target;
    if (!sessionId) return;
    const address = { nodeId: row.producer, workspaceId, sessionId };
    const wake: WorkWake =
      approvalId && runId
        ? { kind: 'approval', ...address, approvalId, runId, messageId: origin.messageId }
        : { kind: 'review', ...(origin.messageId ? { messageId: origin.messageId } : {}) };
    try {
      const command: PersonalAgentRequest['command'] =
        wake.kind === 'review'
          ? { action: 'history', ...address, clientMessageId }
          : {
              action: 'approval.show',
              ...address,
              runId: wake.runId,
              approvalId: wake.approvalId
            };
      if (origin.sourceWorkspace && !this.workspace) throw Error('CAPABILITY_VERSION_UNSUPPORTED');
      const value = origin.sourceWorkspace
        ? await this.workspace!.read(origin, command)
        : await this.read(origin.sourceNode, { ...actor(origin), command });
      // Use the same provenance tag as Workspace messages. Keep markup in receipts inert.
      const tag = serializeComposerTag('mar_session_origin', {
        sessionId,
        name: row.producer + '/' + workspaceId,
        relation: 'other'
      });
      const receipt = JSON.stringify({
        source: {
          kind: wake.kind,
          ...address,
          clientMessageId,
          runId,
          approvalId,
          messageId: origin.messageId,
          subscriptionId: row.id
        },
        reason: target.reason,
        receipt: value
      }).replaceAll('<', '\\u003c');
      const prompt = tag + '\n' + receipt;
      if (origin.sourceWorkspace) {
        await this.workspace!.deliver(origin, row.id, prompt);
        return;
      }
      await this.channels.submit({
        channel: 'WORK_SUBSCRIPTION',
        // A resource revocation may retire this lease while the target reply is in flight.
        valid: () => this.subscriptions.stillBound(row.id),
        sourceNodeId: row.producer,
        userId: origin.userId,
        nodeId: origin.sourceNode,
        conversationId: origin.conversationId,
        revision: origin.revision,
        messageId: row.id,
        wake,
        prompt,
        expiresAt: Number(row.expires_at)
      });
    } catch (error) {
      const code = safeErrorCode(error, 'WORK_WAKE_FAILED');
      if (code === 'CONVERSATION_RUN_ACTIVE') return 'deferred' as const;
      if (
        ![
          'WORKSPACE_ACCESS_DENIED',
          'NODE_ACCESS_DENIED',
          'CONVERSATION_TEMPLATE_NOT_AUTHORIZED',
          'RESOURCE_ACCESS_DENIED',
          'APPROVAL_NOT_FOUND',
          'APPROVAL_EXPIRED',
          'SESSION_NOT_FOUND',
          'CONVERSATION_NOT_FOUND',
          'WORK_INTENT_UNAVAILABLE'
        ].includes(code)
      )
        throw error;
    }
  }

  // A lane serializes admissions, not Runs. Only a confirmed busy rejection survives an attempt.
  private readonly lanes = new Map<number, Lane>();
  private size = 0;
  private closed = false;

  notify(event: WorkEvent, target: AssistantBinding) {
    const { userId } = event;
    if (
      this.closed ||
      !this.access ||
      event.expiresAt <= Date.now() ||
      (event.nodeId === target.nodeId && event.conversationId === target.conversationId)
    )
      return;
    let lane = this.lanes.get(userId);
    if (
      lane &&
      (lane.target.revision !== target.revision || lane.target.autoRevision !== target.autoRevision)
    ) {
      if (lane.target.revision > target.revision || lane.target.autoRevision > target.autoRevision)
        return;
      this.invalidate(userId);
      lane = undefined;
    }
    const id = eventId(event, target);
    if (lane?.entries.has(id)) return;
    if (this.size >= 1024 || (lane?.entries.size ?? 0) >= 32) return;
    if (!lane) {
      lane = { target, entries: new Map(), running: false, idle: false };
      this.lanes.set(userId, lane);
    }
    lane.entries.set(id, { event, ready: true, delay: 1000 });
    this.size++;
    void this.drain(userId, lane);
  }

  idle(userId: number, nodeId: string, conversationId: string) {
    const lane = this.lanes.get(userId);
    if (!lane || lane.target.nodeId !== nodeId || lane.target.conversationId !== conversationId)
      return;
    // Latch the validated edge even if the preceding busy reply is still in flight.
    lane.idle = true;
    void this.drain(userId, lane);
  }

  invalidate(userId: number) {
    const lane = this.lanes.get(userId);
    if (!lane) return;
    for (const entry of lane.entries.values()) clearTimeout(entry.timer);
    this.size -= lane.entries.size;
    this.lanes.delete(userId);
  }
  /** A revoked grant must not revive queued work if it is granted again before IDLE. */
  async revalidate(scope: NodeOperationScope | { templateId: string }) {
    for (const [userId, lane] of this.lanes) {
      if ('userId' in scope && scope.userId !== undefined && scope.userId !== userId) continue;
      if (
        'templateId' in scope ||
        matchesNodeOperation(scope, { userId, nodeId: lane.target.nodeId })
      ) {
        const binding = await this.access!.binding(userId, true).catch(() => undefined);
        if (this.lanes.get(userId) !== lane) continue;
        if (
          binding?.revision !== lane.target.revision ||
          binding.autoRevision !== lane.target.autoRevision
        ) {
          this.invalidate(userId);
          continue;
        }
      }
      for (const [id, entry] of lane.entries) {
        const e = entry.event;
        const workspaceId = e.attention?.workspaceId ?? e.workspaceId;
        if (
          'templateId' in scope
            ? scope.templateId !== e.templateId
            : !matchesNodeOperation(scope, {
                userId,
                nodeId: e.nodeId,
                ...(workspaceId ? { workspaceId } : {})
              })
        )
          continue;
        if (
          !(await this.access!.authorized(e).catch(() => false)) &&
          this.lanes.get(userId) === lane &&
          lane.entries.get(id) === entry
        ) {
          clearTimeout(entry.timer);
          lane.entries.delete(id);
          this.size--;
        }
      }
      if (!lane.entries.size && this.lanes.get(userId) === lane) this.invalidate(userId);
    }
  }
  close() {
    this.closed = true;
    for (const id of this.lanes.keys()) this.invalidate(id);
  }

  private async drain(userId: number, lane: Lane) {
    if (lane.running) return;
    lane.running = true;
    const current = () => this.lanes.get(userId) === lane;
    try {
      while (current()) {
        const next = [...lane.entries].find(([, e]) => e.ready || (lane.idle && e.event.attention));
        if (!next) break;
        const [id, entry] = next;
        const { event } = entry;
        const retry = !entry.ready;
        const active = () => current() && lane.entries.get(id) === entry;
        if (event.attention) lane.idle = false;
        try {
          const result = await this.dispatch(event, lane.target, id, active);
          if (!result && retry) lane.idle = true;
          if (result === 'busy' && active()) {
            entry.ready = false;
            if (event.attention) continue;
            if (Date.now() + entry.delay < event.expiresAt) {
              entry.timer = setTimeout(() => {
                entry.ready = true;
                void this.drain(userId, lane);
              }, entry.delay);
              entry.delay = Math.min(4000, entry.delay * 2);
              continue;
            }
          }
        } catch {
          this.access!.report();
          if (retry) lane.idle = true;
        }
        if (active()) {
          lane.entries.delete(id);
          this.size--;
        }
      }
    } finally {
      lane.running = false;
      if (current() && !lane.entries.size) this.lanes.delete(userId);
    }
  }

  private async dispatch(
    event: WorkEvent,
    target: AssistantBinding,
    id: string,
    current: () => boolean
  ) {
    const access = this.access!;
    if (Date.now() >= event.expiresAt || !(await access.authorized(event))) return false;
    if (!current()) return false;
    return this.channels.submit({
      channel: 'WORKBENCH',
      sourceNodeId: event.nodeId,
      event: event.attention?.kind ?? event.label!,
      userId: event.userId,
      ...target,
      messageId: id,
      prompt: eventPrompt(event),
      expiresAt: event.expiresAt,
      valid: async () => {
        if (
          !current() ||
          (event.attention && !(await access.pending(event.nodeId, event.attention)))
        )
          return false;
        const binding = await access.binding(event.userId);
        return (
          current() &&
          binding?.revision === target.revision &&
          binding.autoRevision === target.autoRevision &&
          binding.nodeId === target.nodeId &&
          binding.conversationId === target.conversationId
        );
      }
    });
  }
}
