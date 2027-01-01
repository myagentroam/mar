import {
  clientMessageIdSchema,
  workReasonSchema,
  runnerNameSchema,
  networkCommandSchema,
  workStartFields,
  workContentSchema,
  workWaitMsSchema,
  workWaitFields,
  workListFields,
  workDeliverySchema
} from './work-input.js';
import { wireInteger, offsetTimestamp } from './wire-values.js';
import { terminalCopySchema } from './terminal-copy.js';
import { z } from 'zod';

const id = z.string().min(1).max(160);
const query = z.string().trim().min(1).max(256);
const content = workContentSchema.refine((text) => text.trim().length > 0);
export const workSignalBindingSchema = z.object({
  notifyId: z.guid(),
  expiresAt: wireInteger.positive()
});
export const workOriginSchema = z.object({
  sourceNode: id,
  sourceWorkspace: id.optional(),
  conversationId: id,
  revision: wireInteger.positive(),
  messageId: clientMessageIdSchema,
  userId: wireInteger.positive()
});
export const delegatedWorkSchema = z.object({
  origin: workOriginSchema,
  binding: workSignalBindingSchema.optional()
});
export const workApprovalRegistrationSchema = z.object({
  origin: workOriginSchema,
  workspaceId: id,
  sessionId: id,
  clientMessageId: clientMessageIdSchema,
  runId: id,
  approvalId: id,
  expiresAt: wireInteger.positive()
});
export const conversationWorkSourceSchema = z.object({
  kind: z.enum(['approval', 'user-input', 'urgent', 'review_requested', 'receipt']),
  nodeId: id
});
export type ConversationWorkSource = z.infer<typeof conversationWorkSourceSchema>;
export const workWakeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('review'),
    messageId: id.optional()
  }),
  z.object({
    kind: z.literal('approval'),
    messageId: id,
    nodeId: id,
    workspaceId: id,
    sessionId: id,
    runId: id,
    approvalId: id
  })
]);
export type WorkWake = z.infer<typeof workWakeSchema>;
export type WorkOrigin = z.infer<typeof workOriginSchema>;
export type WorkApprovalRegistration = z.infer<typeof workApprovalRegistrationSchema>;
export type DelegatedWork = z.infer<typeof delegatedWorkSchema>;
const dispatch = {
  clientMessageId: clientMessageIdSchema,
  content,
  wake: z.literal(true).optional(),
  reason: workReasonSchema.optional()
};
const workspace = { nodeId: id, workspaceId: id };
const dimension = z.number().int().min(1).max(1000);
export const personalTerminalSchema = z
  .strictObject({
    nodeId: id,
    rows: dimension,
    cols: dimension,
    command: z.string().max(65536).optional(),
    copy: terminalCopySchema.optional()
  })
  .refine((input) => input.command === undefined || input.copy === undefined);
const session = { ...workspace, sessionId: id };
const limit = z.number().int().min(1).max(20).optional();
const pageOptions = {
  limit,
  cursor: z.string().min(1).max(4096).optional(),
  since: offsetTimestamp.optional()
};
const marker = z.literal(true).optional();
/** The host validates a closed set of collaboration operations. No shell, credentials or raw RPC. */
export const personalAgentCommandSchema = z
  .discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('session'),
      ...workspace,
      command: z
        .record(z.string(), z.unknown())
        .refine(
          (body) =>
            body.action !== 'network' || networkCommandSchema.safeParse(body.command).success
        )
    }),
    z.strictObject({ action: z.literal('computer'), nodeId: id }),
    z.strictObject({ action: z.literal('terminal'), target: personalTerminalSchema }),
    z.strictObject({ action: z.literal('nodes'), query: z.string().min(1).max(256).optional() }),
    z.strictObject({ action: z.literal('overview') }),
    z.strictObject({
      action: z.literal('runs'),
      ...pageOptions,
      active: marker,
      attention: marker,
      failed: marker
    }),
    z.strictObject({
      action: z.literal('notifications'),
      ...pageOptions,
      unread: marker,
      id: z.string().min(1).max(256).optional()
    }),
    z.strictObject({ action: z.literal('recent'), query: query.optional(), limit }),
    z.strictObject({ action: z.literal('questions'), ...session }),
    z.strictObject({
      action: z.literal('question.answer'),
      ...session,
      runId: id,
      requestId: z.string().min(1).max(256),
      answers: z.record(
        z.string().min(1).max(256),
        z.array(z.string().min(1).max(500)).min(1).max(8)
      )
    }),
    z.strictObject({
      action: z.literal('subscribe'),
      ...session,
      turnId: id,
      reason: dispatch.reason
    }),
    // Internal queue admission only; never a model-facing CLI command.
    z.strictObject({ action: z.literal('receipt.check'), subscriptionId: z.guid() }),
    z.strictObject({ action: z.literal('subscriptions') }),
    z.strictObject({ action: z.literal('unsubscribe'), subscriptionId: z.guid() }),
    z.strictObject({
      action: z.literal('workspaces'),
      nodeId: id.optional(),
      query: query.optional()
    }),
    z.strictObject({
      action: z.literal('list'),
      ...workspace,
      query: query.optional(),
      limit,
      cursor: z.string().max(2048).optional()
    }),
    z.strictObject({
      action: z.literal('start'),
      ...workspace,
      ...dispatch,
      ...workStartFields,
      runner: runnerNameSchema
    }),
    z.strictObject({
      action: z.literal('send'),
      ...session,
      ...dispatch,
      // SEND remains readable for older hosted Node clients. New callers use Composer intent.
      deliveryIntent: workDeliverySchema
    }),
    z.strictObject({ action: z.literal('stop'), ...session, runId: id.optional() }),
    z.strictObject({
      action: z.literal('active'),
      ...workspace,
      scope: z.literal('active').optional(),
      ...workListFields
    }),
    z.strictObject({
      action: z.literal('wait'),
      ...session,
      timeoutMs: workWaitMsSchema.optional(),
      ...workWaitFields
    }),
    z.strictObject({ action: z.literal('goal.get'), ...session }),
    z.strictObject({
      action: z.literal('goal.set'),
      ...session,
      content: z
        .string()
        .trim()
        .min(1)
        .max(19994)
        .refine((s) => s !== '--clear')
    }),
    z.strictObject({ action: z.literal('goal.clear'), ...session }),
    z.strictObject({ action: z.literal('view'), ...session }),
    z.strictObject({ action: z.literal('approval.show'), ...session, runId: id, approvalId: id }),
    z.strictObject({
      action: z.literal('approval.decide'),
      ...session,
      runId: id,
      approvalId: id,
      decision: z.enum(['approve', 'reject'])
    }),
    z.strictObject({ action: z.literal('search'), ...workspace, sessionId: id.optional(), query }),
    z.strictObject({
      action: z.literal('history'),
      ...session,
      page: z.literal(true).optional(),
      cursor: z.string().min(1).max(4096).optional(),
      messageRef: z.string().min(1).max(2048).optional(),
      turnId: id.optional(),
      clientMessageId: clientMessageIdSchema.optional()
    })
  ])
  .refine(
    (value) => value.action !== 'send' || value.deliveryIntent !== 'REPLACE_CURRENT' || !value.wake
  )
  .refine(
    (value) =>
      value.action !== 'runs' ||
      [value.active, value.attention, value.failed].filter(Boolean).length <= 1
  )
  .refine(
    (value) => value.action !== 'notifications' || !value.id || Object.keys(value).length === 2
  )
  .refine(
    (value) => !(value.action !== 'subscribe' && 'reason' in value && value.reason && !value.wake)
  )
  .refine(
    (value) =>
      value.action !== 'history' ||
      (value.page
        ? !value.messageRef && !value.turnId && !value.clientMessageId
        : value.cursor === undefined &&
          [value.messageRef, value.turnId, value.clientMessageId].filter(Boolean).length === 1)
  );
// Shared wire projections for registered work. Only explicitly public fields reach the
// hosted model. Raw session records and Runner payloads are never part of this contract.
const identity = {
  id,
  title: z.string(),
  runner: z.string(),
  status: z.enum(['IDLE', 'RUNNING', 'SLEEPING']),
  runId: id.nullable()
};
const activity = z.object({ state: z.string(), at: z.number().nullable(), truncated: z.boolean() });
const summary = activity.extend({ name: z.string(), summary: z.string() });
export const personalAgentListSchema = z.object({
  view: z.literal('marctl'),
  sessions: z
    .array(
      z.object({
        ...identity,
        latestActivity: summary.extend({ kind: z.enum(['tool', 'message']) }).nullable()
      })
    )
    .max(20),
  nextCursor: z.string().nullable().optional()
});
export const personalAgentViewSchema = z.object({
  view: z.literal('marctl'),
  workspaceId: id,
  activeTurnId: id.nullable().optional(),
  session: z.object({
    ...identity,
    modelId: z.string().nullable(),
    effort: z.string().nullable(),
    queuedCount: wireInteger.nonnegative(),
    latestMessage: activity.extend({ text: z.string(), runId: id.nullable() }).nullable(),
    recentTools: z.array(summary.extend({ runId: id.nullable() })).max(3),
    pendingApprovals: z
      .array(
        z.object({
          runId: id,
          approvalId: id,
          name: z.string(),
          summary: z.string(),
          truncated: z.boolean()
        })
      )
      .max(20)
      .optional(),
    pendingApprovalsTruncated: z.boolean().optional()
  })
});
// Tool-specific input is the operation being reviewed. Keep it intact, not its native wrapper.
export const personalAgentApprovalDetailsSchema = z
  .object({
    toolName: z.string().optional(),
    input: z.unknown().optional(),
    reason: z.string().nullish(),
    command: z.string().optional(),
    cwd: z.string().nullish()
  })
  .refine((details) => JSON.stringify(details).length <= 16_000);
export const personalAgentApprovalSchema = z.object({
  view: z.literal('approval'),
  workspaceId: id,
  sessionId: id,
  runId: id,
  approvalId: id,
  expiresAt: z.number(),
  details: personalAgentApprovalDetailsSchema
});
export const personalAgentHistoryPageSchema = z.object({
  view: z.literal('history'),
  workspaceId: id,
  sessionId: id,
  messages: z
    .array(
      z.object({
        turnId: id,
        kind: z.enum(['user_message', 'assistant_message']),
        text: z.string().max(4000),
        truncated: z.boolean()
      })
    )
    .max(20),
  nextCursor: z.string().max(4096).nullable(),
  truncated: z.boolean(),
  pruned: z.literal(true).optional(),
  deferredOlderHistory: z.boolean().optional()
});
const retainedTurnStatus = z.enum([
  'PREPARING',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'INTERRUPTED',
  'LOST'
]);
// Admission can be known even when the exact turn is no longer retained.
export const workStartReceiptSchema = z.union([
  z.object({ status: z.literal('UNKNOWN'), accepted: z.undefined().optional() }),
  z.object({
    accepted: z.literal(true),
    sessionId: id,
    status: z.union([z.literal('UNKNOWN'), z.literal('QUEUED'), retainedTurnStatus]),
    turnId: id.optional(),
    edited: z.literal(true).optional()
  })
]);
const turnAddress = { view: z.literal('turn'), workspaceId: id, sessionId: id };
export const personalAgentTurnSchema = z.union([
  z.object({
    ...turnAddress,
    status: z.literal('UNKNOWN'),
    turnId: id.optional(),
    clientMessageId: clientMessageIdSchema.optional()
  }),
  z.object({ ...turnAddress, status: z.literal('QUEUED'), clientMessageId: clientMessageIdSchema }),
  z.object({
    ...turnAddress,
    status: retainedTurnStatus,
    turnId: id,
    clientMessageId: clientMessageIdSchema.optional(),
    edited: z.literal(true).optional(),
    text: z.string().max(8192),
    truncated: z.boolean()
  })
]);
export const personalAgentRequestSchema = z.object({
  userId: wireInteger.positive(),
  conversationId: id,
  source: z.enum(['MANUAL', 'SCHEDULED', 'APPROVAL']),
  messageId: id.optional(),
  revision: wireInteger.positive(),
  command: personalAgentCommandSchema
});
export type PersonalAgentCommand = z.infer<typeof personalAgentCommandSchema>;
export function personalAgentReadOnly(command: PersonalAgentCommand) {
  if (command.action === 'session') {
    const body = command.command;
    if (body.action === 'network') {
      const operation = (body.command as { operation?: unknown } | null)?.operation;
      return operation === 'list' || operation === 'view' || operation === 'wait';
    }
    return (
      typeof body.action === 'string' &&
      [
        'history',
        'history.window',
        'history.start',
        'search',
        'goal.get',
        'prompt.get',
        'graph',
        'show',
        'schedule.list',
        'schedule.get',
        'schedule.runs'
      ].includes(body.action)
    );
  }
  return [
    'receipt.check',
    'nodes',
    'overview',
    'runs',
    'notifications',
    'recent',
    'active',
    'wait',
    'questions',
    'workspaces',
    'list',
    'view',
    'history',
    'search',
    'goal.get',
    'subscriptions'
  ].includes(command.action);
}
export type PersonalAgentRequest = z.infer<typeof personalAgentRequestSchema>;
