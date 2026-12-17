import { z } from 'zod';
import {
  automationWebhookChannelSchema,
  webhookTargetSchema,
  scheduledNewSessionSchema,
  scheduledTaskFields,
  scheduledTaskRevisionSchema,
  scheduleToolInputs
} from './scheduled-time.js';

const executionId = z.string().uuid();
const sessionId = z.string().min(1).max(512);
const runner = scheduledNewSessionSchema.shape.runner;
/** Reserved owner partition of the automation index. Never a Workspace grant or a Session ID. */
export const conversationAutomationScope = (userId: number) => '@conversation:' + userId;
export const isConversationAutomationScope = (key: string) => key.startsWith('@conversation:');
const webhookContext = z
  .strictObject({
    provider: automationWebhookChannelSchema,
    target: webhookTargetSchema.optional()
  })
  .optional();
export const conversationAutomationSchema = z.strictObject({
  executionId,
  source: z.enum(['timed', 'webhook']).optional(),
  webhookContext,
  notifyOnTerminal: z.boolean()
});
export type ConversationAutomation = z.infer<typeof conversationAutomationSchema>;
export const automationExecutionApiVersion = 1;
export const automationExecutionCapabilitySchema = z.object({
  apiVersion: z.number().int().positive(),
  timezone: z.string().min(1).max(128).optional(),
  webhookContext: z.literal(true).optional(),
  conversation: z.literal(true).optional(),
  sessionPin: z.literal(true).optional()
});

/** Server-authored input for one execution, never an editable task or an external delivery. */
export const automationDispatchSchema = z
  .strictObject({
    executionId,
    taskId: z.string().uuid(),
    revision: scheduledTaskRevisionSchema,
    workspaceId: z.string().min(1).max(128),
    ownerUserId: z.number().int().positive().safe(),
    objective: scheduledTaskFields.objective,
    webhookContext,
    source: z.enum(['timed', 'webhook']),
    target: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('existing'), sessionId, runner }),
      scheduledNewSessionSchema.extend({ kind: z.literal('newSession') })
    ])
  })
  .refine((input) => input.source === 'webhook' || input.webhookContext === undefined);
export type AutomationDispatch = z.infer<typeof automationDispatchSchema>;

export const automationPrepareSchema = z.strictObject({
  executionId,
  sessionId,
  runner,
  modelId: z.string().max(256).nullable()
});
export type AutomationPrepare = z.infer<typeof automationPrepareSchema>;

export const automationBeginSchema = z.strictObject({ executionId });

export const automationReceiptSchema = z.discriminatedUnion('state', [
  z.strictObject({
    executionId,
    state: z.literal('QUEUED'),
    sessionId: sessionId.optional(),
    queueItemId: z.string().uuid()
  }),
  z.strictObject({
    executionId,
    state: z.literal('SUBMITTED'),
    sessionId: sessionId.optional(),
    runId: z.string().uuid()
  })
]);
export type AutomationReceipt = z.infer<typeof automationReceiptSchema>;

export const automationFenceSchema = z.strictObject({ executionId });
export const automationFenceResultSchema = z.union([
  automationReceiptSchema,
  z.strictObject({ executionId, state: z.enum(['FENCED', 'UNKNOWN']) })
]);
export type AutomationFenceResult = z.infer<typeof automationFenceResultSchema>;

const factAddress = {
  executionId,
  workspaceId: z.string().min(1).max(128),
  sessionId: sessionId.optional(),
  at: z.number().int().nonnegative().safe()
};
const runAddress = { ...factAddress, runId: z.string().uuid() };
export const automationRunFactSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...runAddress, kind: z.literal('started') }),
  z.strictObject({
    ...runAddress,
    kind: z.literal('finished'),
    state: z.enum(['SUCCEEDED', 'FAILED', 'CANCELLED']),
    code: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,127}$/u)
      .optional()
  }),
  z.strictObject({
    ...factAddress,
    kind: z.literal('queueRemoved'),
    queueItemId: z.string().uuid()
  })
]);
export type AutomationExecutionFact = z.infer<typeof automationRunFactSchema>;

/** Explicit Node notifications; history facts and tool responses alone do not create alerts. */
export const automationTerminalNotificationSchema = z.strictObject({
  executionId,
  workspaceId: factAddress.workspaceId,
  runId: runAddress.runId,
  outcome: z.enum(['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED']),
  session: z
    .strictObject({
      id: sessionId.max(128),
      title: z.string().min(1).max(160),
      group: z.enum(['MAIN', 'CHILD'])
    })
    .optional()
});
export type AutomationTerminalNotification = z.infer<typeof automationTerminalNotificationSchema>;
export const automationProposalNotificationSchema = z.strictObject({
  workspaceId: factAddress.workspaceId,
  taskId: z.string().uuid(),
  proposalId: z.string().uuid()
});
export const automationNotificationSchema = z.discriminatedUnion('kind', [
  automationTerminalNotificationSchema.extend({ kind: z.literal('terminal') }),
  automationProposalNotificationSchema.extend({ kind: z.literal('proposal') })
]);
export type AutomationNotification = z.infer<typeof automationNotificationSchema>;

export const automationSessionAddressSchema = z.object({
  workspaceId: factAddress.workspaceId,
  sessionId
});
export type AutomationSessionAddress = z.infer<typeof automationSessionAddressSchema>;
export const automationSessionPinSchema = automationSessionAddressSchema.extend({
  receiptId: executionId
});
export type AutomationSessionPinRequest = z.infer<typeof automationSessionPinSchema>;
export const automationSessionPinCheckSchema = automationSessionAddressSchema.extend({
  receiptId: executionId.optional()
});
export type AutomationSessionPinCheck = z.infer<typeof automationSessionPinCheckSchema>;
export const conversationRetentionBatchSize = 100;
const cleanupIds = z.array(sessionId).max(conversationRetentionBatchSize);
const cleanupCandidate = z.object({
  userId: z.number().int().positive().safe(),
  conversationId: sessionId
});
export type ConversationCleanupCandidate = z.infer<typeof cleanupCandidate>;
export const conversationRetentionCheckSchema = z.object({
  candidates: z.array(cleanupCandidate).min(1).max(conversationRetentionBatchSize)
});
export const conversationRetentionResultSchema = z.object({ allowedIds: cleanupIds });
export const automationSessionPinStatusSchema = z.union([
  z.object({ allowed: z.boolean() }),
  z.object({ error: z.object({ code: z.string().max(128), message: z.string().max(512) }) })
]);

export const automationSessionRemovedSchema = z.strictObject({
  receiptId: z.number().int().positive().safe(),
  workspaceId: factAddress.workspaceId,
  sessionId
});
export const automationSessionRemovalAckSchema = automationSessionRemovedSchema.pick({
  receiptId: true
});

/** Server-owned list invalidation; not part of a Node's Workbench event sequence. */
export const automationChangedMessageSchema = z.strictObject({
  type: z.literal('automation.changed'),
  nodeId: z.string().min(1).max(128),
  workspaceId: factAddress.workspaceId
});
export type AutomationChangedMessage = z.infer<typeof automationChangedMessageSchema>;

/** Agent tool calls are bound to a Session already verified by the connected Node. */
export const automationToolRequestSchema = z.strictObject({
  workspaceId: z.string().min(1).max(128),
  sessionId,
  runner,
  userId: z.number().int().positive().safe(),
  command: z.discriminatedUnion('action', [
    scheduleToolInputs.list.extend({ action: z.literal('list') }),
    scheduleToolInputs.get.extend({ action: z.literal('get') }),
    scheduleToolInputs.create.extend({ action: z.literal('create') }),
    scheduleToolInputs.update.extend({ action: z.literal('update') }),
    scheduleToolInputs.runs.extend({ action: z.literal('runs') })
  ])
});
export type AutomationToolRequest = z.infer<typeof automationToolRequestSchema>;
/** Hosted tools cannot supply a Workspace, Runner or alternative execution target. */
export const conversationScheduleCommandSchema = z.union([
  automationToolRequestSchema.shape.command,
  z.strictObject({
    action: z.enum(['pause', 'resume']),
    taskId: z.string().uuid(),
    expectedRevision: scheduledTaskRevisionSchema
  })
]);
export const conversationToolRequestSchema = z.strictObject({
  conversationId: sessionId,
  userId: automationToolRequestSchema.shape.userId,
  templateId: sessionId,
  command: conversationScheduleCommandSchema
});
export type ConversationToolRequest = z.infer<typeof conversationToolRequestSchema>;
export const scopedAutomationToolSchema = z.union([
  automationToolRequestSchema,
  conversationToolRequestSchema
]);
export const automationToolResponseSchema = z.union([
  z.strictObject({ result: z.record(z.unknown()) }),
  z.strictObject({ error: z.object({ code: z.string(), message: z.string() }) })
]);
