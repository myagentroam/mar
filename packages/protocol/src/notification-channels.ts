import { z } from 'zod';
import { sessionGroupSchema } from './session-group.js';

export const notificationChannelsApiVersion = 3;

export const notificationPreferencesSchema = z
  .object({ email: z.boolean(), push: z.boolean() })
  .strict()
  .refine(({ email, push }) => !(email && push), 'Choose at most one offline channel.');
export type NotificationPreferences = z.infer<typeof notificationPreferencesSchema>;

export const notificationTitleMaxLength = 160;
export const notificationMessageMaxLength = 4000;
export const notificationTitlePattern = /^[^\r\n]*$/u;
export const agentNotificationLabelSchema = z.enum(['review_requested', 'urgent']);
export type AgentNotificationLabel = z.infer<typeof agentNotificationLabelSchema>;

export const notificationInputSchema = z
  .object({
    title: z.string().max(notificationTitleMaxLength).regex(notificationTitlePattern).optional(),
    message: z.string().min(1).max(notificationMessageMaxLength),
    label: agentNotificationLabelSchema.optional()
  })
  .strict();

const executionIdentity = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/u);
export const notificationChannelsRequestSchema = notificationInputSchema.extend({
  executionId: executionIdentity,
  sessionId: executionIdentity,
  workspaceId: executionIdentity,
  userId: z.number().int().positive().safe(),
  source: z.enum(['MANUAL', 'SCHEDULED']),
  callId: z.string().uuid(),
  apiVersion: z.literal(notificationChannelsApiVersion),
  eventType: z.literal('notification'),
  kind: z.literal('AGENT_MESSAGE'),
  occurredAt: z.number().int().nonnegative().safe(),
  sessionTitle: z.string().min(1).max(160),
  sessionGroup: sessionGroupSchema.optional()
});
export type NotificationChannelsRequest = z.infer<typeof notificationChannelsRequestSchema>;

export const conversationNotificationRequestSchema = notificationChannelsRequestSchema
  .omit({ workspaceId: true, sessionId: true, sessionTitle: true, sessionGroup: true })
  .extend({
    targetType: z.literal('CONVERSATION'),
    conversationId: executionIdentity,
    templateId: executionIdentity
  });
export type ConversationNotificationRequest = z.infer<typeof conversationNotificationRequestSchema>;
export const scopedNotificationRequestSchema = z.union([
  notificationChannelsRequestSchema,
  conversationNotificationRequestSchema
]);
export type ScopedNotificationRequest = z.infer<typeof scopedNotificationRequestSchema>;

const workspaceAttentionSchema = z
  .object({
    kind: z.enum(['approval', 'user-input']),
    id: z.string().min(1).max(256),
    runId: z.string().min(1).max(128),
    workspaceId: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(128),
    userId: z.number().int().positive().safe()
  })
  .strict();
export const notificationAttentionRequestSchema = z.union([
  workspaceAttentionSchema,
  workspaceAttentionSchema
    .omit({ workspaceId: true, sessionId: true })
    .extend({ kind: z.literal('approval'), conversationId: executionIdentity })
]);
export type NotificationAttentionRequest = z.infer<typeof notificationAttentionRequestSchema>;

const count = z.number().int().min(0).max(32);
export const pushDeliveryResultSchema = z
  .object({
    status: z.enum(['suppressed', 'skipped', 'accepted', 'partial', 'failed', 'uncertain']),
    reason: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,127}$/u)
      .optional(),
    eligible: count,
    attempted: count,
    accepted: count,
    skipped: count,
    failed: count,
    uncertain: count
  })
  .strict();
export type PushDeliveryResult = z.infer<typeof pushDeliveryResultSchema>;
const channelError = z
  .object({
    code: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u),
    message: z.string().min(1).max(512)
  })
  .strict();
export const notificationChannelsResultSchema = z
  .object({
    callId: z.string().uuid(),
    submitted: z.literal(true)
  })
  .strict();
export type NotificationChannelsResult = z.infer<typeof notificationChannelsResultSchema>;
export const notificationChannelsResponseSchema = z.union([
  notificationChannelsResultSchema,
  z.object({ error: channelError }).strict()
]);
export type NotificationChannelsResponse = z.infer<typeof notificationChannelsResponseSchema>;
