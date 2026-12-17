import { z } from 'zod';
import { agentNotificationLabelSchema } from './notification-channels.js';
import { sessionGroupSchema } from './session-group.js';

const identity = z.string().min(1).max(256);
const timestamp = z.number().int().nonnegative().safe();
const scheduleIdentity = z.string().min(1).max(128);
const occurrenceReference = z
  .object({ kind: z.literal('occurrence'), id: scheduleIdentity })
  .strict();
const proposalReference = z.object({ kind: z.literal('proposal'), id: scheduleIdentity }).strict();
const scheduleTarget = z.object({
  targetType: z.literal('SCHEDULED_TASK'),
  workspaceId: scheduleIdentity,
  taskId: scheduleIdentity,
  taskName: z.string().min(1).max(160)
});

const scheduledNotificationBase = scheduleTarget.extend({
  userId: z.number().int().positive().safe(),
  notificationId: z.string().min(1).max(512),
  runId: scheduleIdentity,
  occurredAt: timestamp
});

// Server-projected automation notices without a canonical Session have no Session route.
export const scheduledTaskNotificationPayloadSchema = z.union([
  scheduledNotificationBase
    .extend({ kind: z.literal('SCHEDULE_PROPOSAL'), reference: proposalReference })
    .strict(),
  scheduledNotificationBase
    .extend({
      kind: z.literal('SCHEDULE_TERMINAL'),
      reference: occurrenceReference,
      outcome: z.enum(['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED'])
    })
    .strict()
]);

export const notificationTargetSchema = z.discriminatedUnion('targetType', [
  z
    .object({
      targetType: z.literal('WORKSPACE_SESSION'),
      nodeId: identity,
      workspaceId: identity,
      sessionId: identity,
      sessionGroup: sessionGroupSchema.optional(),
      sessionName: z.string().optional()
    })
    .strict(),
  z
    .object({
      targetType: z.literal('CONVERSATION'),
      nodeId: identity,
      conversationId: identity,
      conversationName: z.string()
    })
    .strict(),
  scheduleTarget
    .extend({
      nodeId: identity,
      reference: z.discriminatedUnion('kind', [occurrenceReference, proposalReference])
    })
    .strict()
]);

export const serverNotificationSchema = z
  .object({
    id: identity,
    kind: z.enum(['run', 'approval', 'plan', 'user-input', 'schedule', 'agent']),
    title: z.string(),
    message: z.string().max(4000),
    label: agentNotificationLabelSchema.optional(),
    createdAt: timestamp,
    updatedAt: timestamp,
    expiresAt: timestamp,
    read: z.boolean(),
    target: notificationTargetSchema
  })
  .strict()
  .superRefine((notification, context) => {
    if (notification.label !== undefined && notification.kind !== 'agent')
      context.addIssue({
        code: 'custom',
        path: ['label'],
        message: 'Only Agent notifications can have a label.'
      });
  });

export const notificationCreatedSchema = z
  .object({
    type: z.literal('notification.created'),
    notification: serverNotificationSchema
  })
  .strict();

export const notificationPreviewSchema = z
  .object({
    type: z.literal('notification.preview'),
    notificationId: identity,
    disposition: z.enum(['deferred', 'show', 'suppress']),
    deadline: timestamp.optional(),
    expiresAt: timestamp.optional()
  })
  .strict()
  .superRefine((event, context) => {
    const deferred = event.disposition === 'deferred';
    if (deferred !== (event.deadline !== undefined && event.expiresAt !== undefined))
      context.addIssue({
        code: 'custom',
        path: ['deadline'],
        message: 'Only a deferred preview can include a deadline.'
      });
    if (deferred && event.deadline! > event.expiresAt!)
      context.addIssue({
        code: 'custom',
        path: ['deadline'],
        message: 'A deferred preview deadline cannot exceed notification expiry.'
      });
  });

export const NOTIFICATION_TARGET_READ_ID_LIMIT = 250;

export const notificationTargetReadSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('notification.session-read'),
      nodeId: identity,
      workspaceId: identity,
      sessionId: identity,
      notificationIds: z.array(identity).max(NOTIFICATION_TARGET_READ_ID_LIMIT),
      readAt: timestamp
    })
    .strict(),
  z
    .object({
      type: z.literal('notification.conversation-read'),
      nodeId: identity,
      conversationId: identity,
      notificationIds: z.array(identity).max(NOTIFICATION_TARGET_READ_ID_LIMIT),
      readAt: timestamp
    })
    .strict()
]);

export type NotificationTarget = Readonly<z.infer<typeof notificationTargetSchema>>;
export type ServerNotification = Readonly<z.infer<typeof serverNotificationSchema>>;
export type NotificationPreview = Readonly<z.infer<typeof notificationPreviewSchema>>;
