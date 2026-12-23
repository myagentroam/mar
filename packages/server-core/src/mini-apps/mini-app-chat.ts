import type { MiniAppAccess } from './mini-app-access.js';
import { type Pool } from 'mysql2/promise';
import { z } from 'zod';
import { type MiniAppToolRequest } from '@myagentroam/protocol';
import type { ConversationContextDependencies } from '../conversation-context.js';
import { sendHostedInput } from '../conversation-channel.js';
import { requestConversationNode } from '../conversation-http-support.js';
import { MiniAppDeliveries, type MiniAppDispatch } from './mini-app-deliveries.js';
import type { createMiniAppEventHub } from './mini-app-event-hub.js';
const status = z.object({
  status: z.enum([
    'accepted',
    'recover',
    'waiting',
    'rejected',
    'cancelled',
    'unknown',
    'failed',
    'missing_callback'
  ])
});
/** A recovery dispatch contains no original message. Only the Node's durable queued
 * record can supply input, and only after fresh Chat resources have been prepared. */
export function createMiniAppChat(
  pool: Pool,
  now: () => number,
  runtime: () => ConversationContextDependencies,
  notify: ReturnType<typeof createMiniAppEventHub>['changed'],
  supportsDelivery: (nodeId: string) => boolean,
  access: MiniAppAccess
) {
  const scheduled = new Map<string, NodeJS.Timeout>();
  let closed = false;
  function hint(t: MiniAppDispatch) {
    return { deliveryId: t.deliveryId, appId: t.appId, deadline: t.deadline, callback: t.callback };
  }
  const ledger = new MiniAppDeliveries(
    pool,
    now,
    async (t, message) => {
      if (!supportsDelivery(t.nodeId)) {
        await ledger.settle(t, 'rejected');
        throw Error('ACCEPTANCE_REJECTED');
      }
      schedule(t.nodeId, 30000);
      await sendHostedInput(runtime(), {
        ...t,
        messageId: t.deliveryId,
        prompt:
          message.data === undefined
            ? message.text
            : JSON.stringify({ text: message.text, data: message.data }),
        miniAppDelivery: hint(t)
      });
    },
    notify,
    access
  );
  async function probe(t: MiniAppDispatch) {
    if (!supportsDelivery(t.nodeId)) return;
    const result = status.parse(
      await requestConversationNode(
        runtime().nodeControl,
        { userId: t.userId, sessionHash: 'mini-app:' + t.deliveryId },
        t.nodeId,
        'conversation.runtime.miniAppStatus',
        { conversationId: t.conversationId, hint: hint(t) }
      )
    );
    if (result.status === 'waiting') {
      schedule(t.nodeId, Math.max(500, t.deadline - now()));
      return;
    }
    if (result.status === 'recover') {
      await sendHostedInput(runtime(), {
        ...t,
        messageId: t.deliveryId,
        prompt: 'Recover queued Mini App input',
        miniAppDelivery: { ...hint(t), recover: true }
      });
      return 'accepted' as const;
    }
    if (result.status === 'accepted' || result.status === 'rejected') return result.status;
    return t.callback ? { status: result.status } : ('drained' as const);
  }
  function schedule(nodeId: string, delay = 0) {
    if (closed) return;
    const existing = scheduled.get(nodeId);
    if (existing && delay !== 0) return;
    clearTimeout(existing);
    scheduled.set(
      nodeId,
      setTimeout(() => {
        scheduled.delete(nodeId);
        void ledger.reconcile(probe, nodeId).catch(() => schedule(nodeId, 10000));
      }, delay).unref()
    );
  }
  return {
    ledger,
    schedule,
    async start() {
      for (const node of await ledger.unfinishedNodes()) schedule(node);
    },
    close() {
      closed = true;
      for (const timer of scheduled.values()) clearTimeout(timer);
      scheduled.clear();
    },
    async callback(nodeId: string, input: MiniAppToolRequest) {
      const { userId, conversationId, command } = input;
      if (command.action !== 'callback') throw Error('APP_CALLBACK_INVALID');
      const { deliveryId, action: _, ...outcome } = command;
      await ledger.settle({ userId, conversationId, nodeId, deliveryId }, outcome);
      return { deliveryId, received: true };
    }
  };
}
