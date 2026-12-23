import { createHash } from 'node:crypto';
import { z } from 'zod';
import type {
  ConversationAutomation,
  ConversationWorkSource,
  WorkWake
} from '@myagentroam/protocol';
import {
  prepareConversationMessageContext,
  type ConversationContextDependencies
} from './conversation-context.js';
import { requestConversationNode } from './conversation-http-support.js';
import { definiteNodeRejection } from './node-request-error.js';

export type HostedInput = {
  userId: number;
  nodeId: string;
  conversationId: string;
  messageId: string;
  prompt: string;
};
type Admission = HostedInput &
  (
    | { miniAppDelivery: import('@myagentroam/protocol').MiniAppDeliveryHint }
    | {
        automation: ConversationAutomation;
        templateId: string;
        signal: AbortSignal;
        authorize: () => void;
      }
    | {
        queueSource: ConversationWorkSource;
        revision: number;
        expiresAt: number;
        wake?: WorkWake;
        valid?: () => Promise<boolean>;
      }
  );

/** Shared hosted target adapter. Preparation errors are never busy admission receipts. */
export async function sendHostedInput(runtime: ConversationContextDependencies, input: Admission) {
  const { userId, nodeId, conversationId, messageId, prompt } = input;
  const actor = {
    userId,
    sessionHash: createHash('sha256')
      .update('hosted-input:' + messageId)
      .digest('base64url')
  };
  const prepared = await prepareConversationMessageContext(
    runtime,
    actor,
    { nodeId, conversationId },
    undefined
  );
  if ('automation' in input) {
    if (!prepared.available || prepared.templateId !== input.templateId)
      throw new Error('CONVERSATION_TEMPLATE_NOT_PUBLISHED');
    input.signal.throwIfAborted();
    input.authorize();
  } else if ('miniAppDelivery' in input) {
    if (!prepared.available) throw Error('CONVERSATION_TEMPLATE_NOT_PUBLISHED');
    prepared.preparedExecution.dispatchHints = {
      ...prepared.preparedExecution.dispatchHints,
      miniAppDelivery: input.miniAppDelivery
    };
  } else {
    const hints = prepared.preparedExecution.dispatchHints;
    if (
      !prepared.available ||
      hints?.personalAgentRevision !== input.revision ||
      (input.valid && !(await input.valid())) ||
      Date.now() >= input.expiresAt
    )
      return false;
    // Optional metadata belongs in extensible dispatch hints, not the strict message body.
    hints.queueSource = input.queueSource;
    if (input.wake) hints.workWake = input.wake;
  }
  const result = await requestConversationNode(
    runtime.nodeControl,
    { ...actor, preparedExecution: prepared.preparedExecution },
    nodeId,
    'conversation.runtime.message',
    {
      conversationId,
      clientMessageId: messageId,
      prompt,
      attachmentIds: [],
      __sourceTemplateId: prepared.templateId,
      ...('automation' in input ? { __automation: input.automation } : {})
    }
  ).catch((error: unknown) => {
    if (
      'queueSource' in input &&
      !input.wake &&
      definiteNodeRejection(error) === 'CONVERSATION_RUN_ACTIVE'
    )
      return 'busy';
    throw error;
  });
  if (result === 'busy') return 'busy' as const;
  if (typeof result === 'object' && result && 'queueItemId' in result)
    return z.object({ queueItemId: z.string().uuid() }).parse(result);
  return z.object({ run: z.object({ id: z.string().min(1) }) }).parse(result).run;
}
