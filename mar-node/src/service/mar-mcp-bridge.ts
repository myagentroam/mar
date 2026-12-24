import { deliverWorkspaceFile } from './file-delivery.js';
import {
  deliveryToolDescription,
  deliveryToolInput,
  notificationToolDescription,
  notificationToolInput
} from './builtin-tool-contracts.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { BuiltinMcpEndpoint, mcpResult } from '../mcp/builtin-endpoint.js';
import { NODE_MCP } from '../mcp/naming.js';
import { McpCapabilityToken } from '../mcp/capability-token.js';
import {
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

type Capability = z.infer<typeof capabilitySchema>;

interface CurrentCapability extends Capability {
  readonly sessionGroup?: import('@myagentroam/protocol').SessionGroup;
  readonly sessionTitle?: string;
}

/** One execution-scoped endpoint. Runtime owns admission; each tool owns its domain checks. */
export class MarMcpBridge {
  private readonly tokens = new McpCapabilityToken(NODE_MCP.mar.name, capabilitySchema);
  private readonly endpoint = new BuiltinMcpEndpoint({
    name: NODE_MCP.mar.name,
    callers: {
      [NODE_MCP.mar.tools.send]: ['direct', 'programmatic'],
      [NODE_MCP.mar.tools.deliver]: ['direct', 'programmatic']
    },
    verify: (token) => this.tokens.verify(token),
    register: (server, context) => {
      server.registerTool(
        NODE_MCP.mar.tools.send,
        {
          description: notificationToolDescription,
          inputSchema: notificationToolInput
        },
        (args) => this.send(context().claims, args)
      );
      server.registerTool(
        NODE_MCP.mar.tools.deliver,
        { description: deliveryToolDescription, inputSchema: deliveryToolInput },
        async (args) => {
          const current = this.resolve(context().claims);
          if (!current) throw new Error('DELIVERY_CAPABILITY_STALE');
          const root = this.workspacePath(current.workspaceId);
          if (!root) throw new Error('WORKSPACE_NOT_FOUND');
          const delivered = await deliverWorkspaceFile(root, args);
          context().signal.throwIfAborted();
          return mcpResult({ delivered });
        }
      );
    }
  });

  constructor(
    private readonly resolve: (capability: Capability) => CurrentCapability | undefined,
    private readonly channels: {
      readonly supported: () => boolean;
      readonly send: (input: NotificationChannelsRequest) => Promise<NotificationChannelsResult>;
    },
    private readonly workspacePath: (id: string) => string | undefined = () => undefined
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

export function resolveMarCapability(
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
