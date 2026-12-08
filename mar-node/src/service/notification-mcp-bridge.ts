import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { BuiltinMcpEndpoint, mcpResult } from '../mcp/builtin-endpoint.js';
import { NODE_MCP } from '../mcp/naming.js';
import { McpCapabilityToken } from '../mcp/capability-token.js';
import {
  agentNotificationLabelSchema,
  notificationMessageMaxLength,
  notificationTitleMaxLength,
  notificationTitlePattern,
  notificationChannelsRequestSchema,
  notificationChannelsApiVersion,
  type NotificationChannelsRequest,
  type NotificationChannelsResult
} from '@myagentroam/protocol';
import type { NodeRuntimeState } from '../runtime-state.js';
import { sessionGroup } from '../session/session-presentation-service.js';

const capabilitySchema = z.object({
  executionId: z.string(),
  sessionId: z.string(),
  workspaceId: z.string(),
  userId: z.number().int().positive(),
  source: z.enum(['MANUAL', 'SCHEDULED'])
});

const notificationToolInput = z.strictObject({
  title: z.string().max(notificationTitleMaxLength).regex(notificationTitlePattern).optional(),
  message: z.string().min(1).max(notificationMessageMaxLength),
  label: z.enum(agentNotificationLabelSchema.options).optional()
});
type Capability = z.infer<typeof capabilitySchema>;

interface CurrentCapability extends Capability {
  readonly sessionGroup?: import('@myagentroam/protocol').SessionGroup;
  readonly sessionTitle?: string;
}

/** Projects Notification Tools; execution and delivery authority stay with Runtime and Server. */
export class NotificationMcpBridge {
  private readonly tokens = new McpCapabilityToken(NODE_MCP.notification.name, capabilitySchema);
  private readonly endpoint = new BuiltinMcpEndpoint({
    name: NODE_MCP.notification.name,
    callers: { [NODE_MCP.notification.tools.send]: ['direct', 'programmatic'] },
    verify: (token) => this.tokens.verify(token),
    register: (server, context) => {
      server.registerTool(
        NODE_MCP.notification.tools.send,
        {
          description:
            'Submit a workbench notification to the initiating account. ' +
            'Send a notification only when the user explicitly requests one or when their timely attention or action is needed. ' +
            'On Servers that support labels, optionally label it review_requested or urgent. The Server applies that account’s offline notification preferences. The response only confirms in-app submission, not external delivery. Do not include secrets or retry after an uncertain submission.',
          inputSchema: notificationToolInput
        },
        (args) => this.send(context().claims, args)
      );
    }
  });

  constructor(
    private readonly resolve: (capability: Capability) => CurrentCapability | undefined,
    private readonly channels: {
      readonly supported: () => boolean;
      readonly send: (input: NotificationChannelsRequest) => Promise<NotificationChannelsResult>;
    }
  ) {}

  prepare(capability: Capability) {
    return this.endpoint.descriptor(this.tokens.sign(capability));
  }
  close() {
    return this.endpoint.close();
  }

  private async send(capability: Capability, args: z.infer<typeof notificationToolInput>) {
    try {
      const current = this.resolve(capability);
      if (current === undefined) throw new Error('NOTIFICATION_CAPABILITY_STALE');
      if (!this.channels.supported()) throw new Error('NOTIFICATION_UNSUPPORTED');
      const value = notificationChannelsRequestSchema.safeParse({
        ...args,
        ...current,
        callId: randomUUID(),
        apiVersion: notificationChannelsApiVersion,
        eventType: 'notification',
        kind: 'AGENT_MESSAGE',
        occurredAt: Date.now(),
        sessionTitle: current.sessionTitle ?? current.sessionId
      });
      if (!value.success) throw new Error('NOTIFICATION_INPUT_INVALID');
      const result = await this.channels.send(value.data);
      return mcpResult({ submitted: result.submitted });
    } catch (error) {
      if (error instanceof Error && error.message === 'NOTIFICATION_LABEL_UNSUPPORTED')
        throw new Error(
          'NOTIFICATION_LABEL_UNSUPPORTED: This Server does not support notification labels. Nothing was submitted.'
        );
      if (error instanceof Error && /^NOTIFICATION_[A-Z0-9_]+$/u.test(error.message)) throw error;
      throw new Error('NOTIFICATION_SUBMISSION_UNCERTAIN');
    }
  }
}

export function resolveNotificationCapability(
  runtime: Pick<NodeRuntimeState, 'resolveMcpExecution' | 'getAgentSession'>,
  capability: Capability
): CurrentCapability | undefined {
  const run = runtime.resolveMcpExecution(capability);
  const session = runtime.getAgentSession(capability.sessionId);
  if (
    run === undefined ||
    session === undefined ||
    (run.source === 'SCHEDULED' ? 'SCHEDULED' : 'MANUAL') !== capability.source
  )
    return undefined;
  return {
    ...capability,
    sessionId: session.id,
    sessionGroup: sessionGroup(session),
    sessionTitle: session.customTitle ?? session.runnerTitle ?? session.id
  };
}
