import {
  authorizeConversationBinding,
  type ConversationContextDependencies
} from './conversation-context.js';
import { sendHostedInput } from './conversation-channel.js';
import { claimedWebhookContext } from './automation-store.js';
import type { AutomationDispatchInput } from './automation-dispatch-bridge.js';
import type { UserNodeAuthorization } from './node-access-contracts.js';

/** Hosted targets use the send-message authorization path, not Workspace execution preparation. */
export function conversationAutomations(
  input: ConversationContextDependencies,
  supported: (nodeId: string) => boolean
) {
  return {
    supported,
    async authorize(actor: UserNodeAuthorization, nodeId: string, conversationId: string) {
      const { template } = await authorizeConversationBinding(input, actor, {
        nodeId,
        conversationId
      });
      if (!template.available) throw new Error('CONVERSATION_TEMPLATE_NOT_PUBLISHED');
      return template.id;
    },
    async dispatch({ claim, signal }: AutomationDispatchInput, authorize: () => void) {
      const { id, task } = claim;
      const { nodeId, conversation } = task;
      if (!conversation || !supported(nodeId)) throw new Error('CAPABILITY_UNAVAILABLE');
      const run = await sendHostedInput(input, {
        userId: task.ownerUserId,
        nodeId,
        conversationId: conversation.id,
        messageId: id,
        prompt: task.objective,
        templateId: conversation.templateId,
        signal,
        authorize,
        automation: {
          executionId: id,
          ...(claim.delivery ? { source: 'webhook' as const } : {}),
          notifyOnTerminal: task.notifyOnTerminal,
          ...claimedWebhookContext(claim)
        }
      });
      if (!run || run === 'busy') throw new Error('SCHEDULE_RECEIPT_INVALID');
      if ('queueItemId' in run)
        return {
          state: 'QUEUED',
          executionId: id,
          sessionId: conversation.id,
          queueItemId: run.queueItemId
        };
      return { state: 'SUBMITTED', executionId: id, sessionId: conversation.id, runId: run.id };
    }
  };
}
