import { createHash } from 'node:crypto';
import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import { serializeComposerTag } from '@myagentroam/protocol';
import type {
  PersonalAgentRequest,
  WorkApprovalRegistration,
  WorkOrigin,
  WorkWake
} from '@myagentroam/protocol';
import { safeErrorCode } from './http-errors.js';
import { WorkSubscriptions, type Subscription } from './work-subscriptions.js';
import {
  prepareConversationMessageContext,
  type ConversationContextDependencies
} from './conversation-context.js';
import { requestConversationNode } from './conversation-http-support.js';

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
const identity = (producer: string, t: Target) => [
  t.approvalId ? 'pa.approval' : 'pa.completion',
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
/** PA-specific receiver. Subscription storage never sees model input or work output. */
export class PersonalAgentWake {
  readonly subscriptions: WorkSubscriptions;
  constructor(
    pool: Pool,
    private readonly runtime: ConversationContextDependencies,
    private readonly read: Read
  ) {
    const receive = (row: Subscription) => this.receive(row);
    this.subscriptions = new WorkSubscriptions(pool, {
      'pa.completion': receive,
      'pa.approval': receive
    });
  }
  async register(producer: string, target: Target) {
    const { origin } = target;
    return this.subscriptions.register({
      userId: origin.userId,
      producer,
      receiver: 'pa.completion',
      identity: identity(producer, target),
      matches: (row) => {
        const saved = context(row);
        if (
          saved.origin.revision !== origin.revision ||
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
      expiresAt <= Date.now() ||
      (await this.runtime.personalAgentRevision?.(origin.userId, {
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
      context: target,
      identity: key,
      expiresAt
    });
    if (!result.bound) await this.subscriptions.bind(result.notifyId, target, key);
    return { notifyId: result.notifyId };
  }
  private async active(origin: WorkOrigin) {
    return (await this.subscriptions.list(origin.userId, 'pa.completion')).filter(
      (row) => context(row).origin.revision === origin.revision
    );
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
      const value = await this.read(origin.sourceNode, {
        ...actor(origin),
        command:
          wake.kind === 'review'
            ? { action: 'history', ...address, clientMessageId }
            : {
                action: 'approval.show',
                ...address,
                runId: wake.runId,
                approvalId: wake.approvalId
              }
      });
      const user = {
        userId: origin.userId,
        sessionHash: createHash('sha256')
          .update('work-wake:' + row.id)
          .digest('base64url')
      };
      const prepared = await prepareConversationMessageContext(
        this.runtime,
        user,
        { nodeId: origin.sourceNode, conversationId: origin.conversationId },
        undefined
      );
      const hints = prepared.preparedExecution.dispatchHints;
      if (
        !prepared.available ||
        hints?.personalAgentRevision !== origin.revision ||
        Date.now() >= Number(row.expires_at)
      )
        return;
      hints.workWake = wake;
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
      const result = await requestConversationNode(
        this.runtime.nodeControl,
        { ...user, preparedExecution: prepared.preparedExecution },
        origin.sourceNode,
        'conversation.runtime.message',
        {
          conversationId: origin.conversationId,
          clientMessageId: row.id,
          prompt,
          attachmentIds: [],
          __sourceTemplateId: prepared.templateId
        }
      );
      z.object({ run: z.object({ id: z.string().min(1) }) }).parse(result);
    } catch (error) {
      const code = safeErrorCode(error, 'WORK_WAKE_FAILED');
      if (code === 'CONVERSATION_RUN_ACTIVE') return 'deferred' as const;
      if (
        ![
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
}
