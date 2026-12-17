import { serializeComposerTag, type ChannelOrigin, type WorkWake } from '@myagentroam/protocol';
import type {
  SessionInputContext,
  SessionInputService,
  SessionMessageInput
} from './session-input-service.js';
import type { AutomationDispatchInput } from './automation-dispatch-bridge.js';
import type { AutomationSubmissionReceipt } from './automation-store.js';
import { sendHostedInput, type HostedInput } from './conversation-channel.js';
import type { ConversationContextDependencies } from './conversation-context.js';
import { definiteNodeRejection } from './node-request-error.js';

type ShareInput = {
  channel: 'WEB_SHARE';
  context: SessionInputContext;
  origin: ChannelOrigin;
  message: SessionMessageInput;
};
type WorkInput = HostedInput & {
  sourceNodeId: string;
  revision: number;
  expiresAt: number;
  valid?: () => Promise<boolean>;
} & (
    | { channel: 'WORKBENCH'; event: 'approval' | 'user-input' | 'urgent' | 'review_requested' }
    | { channel: 'WORK_SUBSCRIPTION'; wake: WorkWake }
  );
type HookInput = { channel: 'WEBHOOK'; input: AutomationDispatchInput };
type Admission = 'submitted' | 'queued' | 'busy' | 'skipped' | 'failed';
interface ChannelRecord {
  channel: ShareInput['channel'] | WorkInput['channel'] | 'github' | 'gitlab';
  event: string;
  userId: number;
  nodeId: string;
  messageId: string;
  workspaceId?: string;
  sessionId?: string;
  conversationId?: string;
  taskId?: string;
}

/** The only external execution ingress. Adapters own credentials, binding and retry policy.
 * Only a content-free projection crosses the observation boundary, never the input itself. */
export class InboundChannel {
  constructor(
    private readonly ports: {
      sessions?: Pick<SessionInputService, 'submitMessage' | 'interrupt' | 'executeCommand'>;
      conversations?: ConversationContextDependencies;
      dispatch?: (input: AutomationDispatchInput) => Promise<AutomationSubmissionReceipt>;
      observe?: (record: ChannelRecord, outcome: Admission) => void | Promise<void>;
    }
  ) {}
  submit(input: ShareInput): Promise<unknown>;
  submit(input: HookInput): Promise<AutomationSubmissionReceipt>;
  submit(input: WorkInput): Promise<boolean | 'busy'>;
  async submit(input: ShareInput | WorkInput | HookInput): Promise<unknown> {
    switch (input.channel) {
      case 'WEB_SHARE': {
        const { context, origin, message } = input;
        const { nodeId, workspaceId, sessionId, user } = context;
        return this.admit(
          {
            channel: input.channel,
            event: 'message',
            userId: user.userId,
            nodeId,
            workspaceId,
            sessionId,
            messageId: message.clientMessageId
          },
          () => {
            const tag = serializeComposerTag('mar_channel', origin);
            return this.ports.sessions!.submitMessage(context, {
              ...message,
              content: message.content ? tag + '\n' + message.content : tag
            });
          }
        );
      }
      case 'WEBHOOK': {
        const { task, delivery, id } = input.input.claim;
        if (!delivery) throw new Error('SCHEDULE_DISPATCH_INVALID');
        return this.admit(
          {
            channel: delivery.channel,
            event: delivery.target?.event ?? 'webhook',
            messageId: id,
            taskId: task.id,
            userId: task.ownerUserId,
            nodeId: task.nodeId,
            ...(task.conversation
              ? { conversationId: task.conversation.id }
              : {
                  workspaceId: task.workspaceId,
                  ...(task.sessionId ? { sessionId: task.sessionId } : {})
                })
          },
          () => this.ports.dispatch!(input.input)
        );
      }
      default: {
        const { channel, userId, nodeId, conversationId, messageId } = input;
        const result = await this.admit(
          {
            channel,
            event: channel === 'WORKBENCH' ? input.event : input.wake.kind,
            userId,
            nodeId,
            conversationId,
            messageId
          },
          () =>
            sendHostedInput(this.ports.conversations!, {
              ...input,
              queueSource: {
                nodeId: input.sourceNodeId,
                kind:
                  input.channel === 'WORKBENCH'
                    ? input.event
                    : input.wake.kind === 'approval'
                      ? 'approval'
                      : 'receipt'
              }
            })
        );
        return result === 'busy' ? result : Boolean(result);
      }
    }
  }
  private async admit<T>(record: ChannelRecord, send: () => Promise<T>): Promise<T> {
    let outcome: Admission = 'failed';
    try {
      const result = await send();
      outcome =
        result === 'busy'
          ? 'busy'
          : result === false
            ? 'skipped'
            : result &&
                typeof result === 'object' &&
                ('queueItemId' in result || ('delivery' in result && result.delivery === 'QUEUED'))
              ? 'queued'
              : 'submitted';
      return result;
    } catch (error) {
      if (definiteNodeRejection(error) === 'CONVERSATION_RUN_ACTIVE') outcome = 'busy';
      throw error;
    } finally {
      // Neither synchronous failures nor rejected observers may affect admission.
      if (this.ports.observe)
        void Promise.resolve()
          .then(() => this.ports.observe?.(record, outcome))
          .catch(() => undefined);
    }
  }
  interrupt(context: SessionInputContext) {
    return this.ports.sessions!.interrupt(context);
  }
  executeCommand(
    context: SessionInputContext,
    input: { commandId: string; input: string; modelId?: string }
  ) {
    return this.ports.sessions!.executeCommand(context, input);
  }
}
