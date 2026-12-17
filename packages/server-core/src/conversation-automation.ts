import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  authorizeConversationBinding,
  prepareConversationMessageContext,
  type ConversationContextDependencies
} from './conversation-context.js';
import { requestConversationNode } from './conversation-http-support.js';
import type { AutomationDispatchInput } from './automation-scheduler.js';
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
    async dispatch(
      { claim: { id, task }, signal }: AutomationDispatchInput,
      authorize: () => void
    ) {
      const { nodeId, conversation } = task;
      if (!conversation || !supported(nodeId)) throw new Error('CAPABILITY_UNAVAILABLE');
      // Bind the single dispatch to its execution, never a browser Cookie or a stored login.
      const actor = {
        userId: task.ownerUserId,
        sessionHash: createHash('sha256')
          .update('conversation-automation:' + id)
          .digest('base64url')
      };
      const context = await prepareConversationMessageContext(
        input,
        actor,
        { nodeId, conversationId: conversation.id },
        undefined
      );
      if (!context.available || context.templateId !== conversation.templateId)
        throw new Error('CONVERSATION_TEMPLATE_NOT_PUBLISHED');
      signal.throwIfAborted();
      authorize();
      const result = await requestConversationNode(
        input.nodeControl,
        { ...actor, preparedExecution: context.preparedExecution },
        nodeId,
        'conversation.runtime.message',
        {
          conversationId: conversation.id,
          clientMessageId: id,
          prompt: task.objective,
          attachmentIds: [],
          __sourceTemplateId: context.templateId,
          __automation: { executionId: id, notifyOnTerminal: task.notifyOnTerminal }
        }
      );
      const { run } = z.object({ run: z.object({ id: z.string().uuid() }) }).parse(result);
      return { state: 'SUBMITTED', executionId: id, sessionId: conversation.id, runId: run.id };
    }
  };
}
