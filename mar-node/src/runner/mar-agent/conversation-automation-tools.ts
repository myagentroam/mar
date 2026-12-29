import { scheduleModelResult } from '../../service/builtin-tool-results.js';
import { deliveryEventData } from './delivery-event.js';
import type { ConversationRuntimeRunInput } from '../../hosting/runtime-contracts.js';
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
import { scheduleTimeGuidance } from '../../schedule-guidance.js';
import {
  deliveryFallback,
  deliveryToolDescription,
  deliveryToolInput,
  notificationToolDescription,
  notificationToolInput
} from '../../service/builtin-tool-contracts.js';

export type ConversationScheduleTool = (
  request: ConversationToolRequest,
  signal: AbortSignal
) => Promise<unknown>;
export type ConversationNotify = (
  input: ConversationNotificationRequest
) => Promise<NotificationChannelsResult>;

// Project each protocol schema separately to keep trigger definitions inline for strict providers.
// The command union below owns action-specific validation, not this flat model-facing catalog.
const properties = Object.values(scheduleToolInputs).map(
  (schema) =>
    toJsonSchemaCompat(schema as unknown as Parameters<typeof toJsonSchemaCompat>[0]).properties
);
const automation = {
  name: 'automation',
  parallelSafety: 'serial' as const,
  allowedCallers: ['direct' as const, 'programmatic' as const],
  description:
    'Manage timed tasks in this chat only. list: optional cursor and limit. get: taskId. runs: taskId, optional before and limit. ' +
    'create: name, objective (what to do), triggers. Creation enables the task immediately. Report the next trigger and time zone. If uncertain, list before retrying. ' +
    'update, pause, resume: taskId and expectedRevision from get. On conflict, read again. Only update takes patch; include only changed fields. patch.triggers replaces the entire schedule. ' +
    scheduleTimeGuidance,
  inputSchema: {
    type: 'object' as const,
    properties: {
      action: { type: 'string', enum: [...Object.keys(scheduleToolInputs), 'pause', 'resume'] },
      ...Object.assign({}, ...properties)
    },
    required: ['action'],
    additionalProperties: false
  }
};
// Host tools use the same search registry as MCP but supply their own discovery text.
const automationCatalog = { source: 'Chat scheduled tasks', revision: '1' };
const delivery = {
  name: 'mar_deliver',
  parallelSafety: 'serial' as const,
  allowedCallers: ['direct' as const, 'programmatic' as const],
  description: deliveryToolDescription,
  inputSchema: z.toJSONSchema(deliveryToolInput, { target: 'draft-7' })
};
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
  invoke?: ConversationRuntimeRunInput['automationTool'],
  notify?: ConversationRuntimeRunInput['notify'],
  deliver?: ConversationRuntimeRunInput['deliver']
): LocalAgentExecutionExtensions {
  return {
    isToolAvailable: (_name, ctx) => ctx.sessionId === sessionId,
    tools: [
      ...(invoke ? [automation] : []),
      ...(notify ? [notification] : []),
      ...(deliver ? [delivery] : [])
    ],
    deferredTools: invoke ? [{ ...automationCatalog, name: automation.name }] : [],
    skillCatalogs: invoke
      ? [
          {
            ...automationCatalog,
            files: [],
            describe: ({ tools }) =>
              tools.has(automation.name)
                ? `Tool ${automation.name}: [deferred] Create, list, inspect, update, pause or resume scheduled tasks in this chat and view their run history.`
                : ''
          }
        ]
      : [],
    executeTool: async (call, ctx) => {
      ctx.signal.throwIfAborted();
      if (call.name === delivery.name && deliver) {
        const parsed = deliveryToolInput.safeParse(call.arguments);
        if (!parsed.success)
          throw new AgentError(
            'MAR_AGENT_TOOL_INPUT_INVALID',
            'Check the delivery path and title. ' + deliveryFallback
          );
        let delivered;
        try {
          delivered = await deliver(parsed.data);
        } catch {
          throw new AgentError(
            'MAR_AGENT_TOOL_INPUT_INVALID',
            'Check the file path and access in this chat.'
          );
        }
        const receipt = deliveryEventData(delivered);
        return { content: JSON.stringify(receipt), data: receipt, eventData: receipt };
      }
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
      const parsed = conversationScheduleCommandSchema.safeParse(call.arguments);
      if (call.name !== automation.name || !invoke || !parsed.success)
        throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Invalid chat automation command.');
      const data = await invoke(parsed.data, ctx.signal);
      const visible = scheduleModelResult(parsed.data.action, data);
      return { content: JSON.stringify(visible), data: visible };
    }
  };
}
