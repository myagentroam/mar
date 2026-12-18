import { randomUUID } from 'node:crypto';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { z } from 'zod';
import type { LocalAgentExecutionExtensions } from '@myagentroam/agent/host';
import { AgentError } from '@myagentroam/agent';
import {
  notificationChannelsApiVersion,
  scheduleToolInputs,
  conversationScheduleCommandSchema,
  type ConversationToolRequest,
  type ConversationNotificationRequest,
  type NotificationChannelsResult
} from '@myagentroam/protocol';
import { NODE_MCP } from '../../mcp/naming.js';
import {
  notificationToolDescription,
  notificationToolInput,
  scheduleToolDescriptions
} from '../../service/builtin-tool-contracts.js';

export type ConversationScheduleTool = (
  request: ConversationToolRequest,
  signal: AbortSignal
) => Promise<unknown>;
export type ConversationNotify = (
  input: ConversationNotificationRequest
) => Promise<NotificationChannelsResult>;
const statusInput = scheduleToolInputs.update.omit({ patch: true });
const inputs = { ...scheduleToolInputs, pause: statusInput, resume: statusInput };
const names = {
  ...NODE_MCP.schedule.tools,
  pause: 'pause_automation',
  resume: 'resume_automation'
};
const descriptions = {
  ...scheduleToolDescriptions,
  pause: 'Pause the given task at its current revision.',
  resume: 'Resume the given task at its current revision.'
};
const actions = Object.keys(inputs) as (keyof typeof inputs)[];
const schedules = actions.map((action) => ({
  name: names[action],
  parallelSafety: 'serial' as const,
  // The SDK hides the direct listing when Code Mode is enabled.
  allowedCallers: ['direct' as const, 'programmatic' as const],
  description: 'Only for this chat. Creation enables the task immediately. ' + descriptions[action],
  inputSchema: toJsonSchemaCompat(
    inputs[action] as unknown as Parameters<typeof toJsonSchemaCompat>[0]
  )
}));
const notification = {
  name: 'mar_send_notification',
  parallelSafety: 'serial' as const,
  allowedCallers: ['direct' as const],
  description: notificationToolDescription,
  inputSchema: z.toJSONSchema(notificationToolInput, { target: 'draft-7' })
};

/** Only the admitted Run supplies identity. Tools share Workspace contracts, not Workspace grants. */
export function conversationAutomationTools(
  sessionId: string,
  invoke?: (command: ConversationToolRequest['command'], signal: AbortSignal) => Promise<unknown>,
  notify?: (
    request: Omit<
      ConversationNotificationRequest,
      'userId' | 'templateId' | 'conversationId' | 'source'
    >
  ) => Promise<NotificationChannelsResult>
): LocalAgentExecutionExtensions {
  return {
    isToolAvailable: (_name, ctx) => ctx.sessionId === sessionId,
    tools: [...(invoke ? schedules : []), ...(notify ? [notification] : [])],
    executeTool: async (call, ctx) => {
      ctx.signal.throwIfAborted();
      if (call.name === notification.name && notify) {
        const parsed = notificationToolInput.safeParse(call.arguments);
        if (!parsed.success)
          throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Invalid notification.');
        const { submitted } = await notify({
          ...parsed.data,
          executionId: ctx.executionId,
          targetType: 'CONVERSATION',
          callId: randomUUID(),
          occurredAt: Date.now(),
          apiVersion: notificationChannelsApiVersion,
          eventType: 'notification',
          kind: 'AGENT_MESSAGE'
        });
        return { content: JSON.stringify({ submitted }) };
      }
      const action = actions.find((key) => names[key] === call.name);
      const parsed = conversationScheduleCommandSchema.safeParse({
        ...(call.arguments as Record<string, unknown>),
        action
      });
      if (!parsed.success || !invoke)
        throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Invalid chat automation command.');
      const data = await invoke(parsed.data, ctx.signal);
      return { content: JSON.stringify(data), data };
    }
  };
}
