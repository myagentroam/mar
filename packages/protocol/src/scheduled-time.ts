import { z } from 'zod';

const integers = (min: number, max: number) =>
  z
    .array(z.number().int().min(min).max(max))
    .min(1)
    .max(max - min + 1);
// Give each trigger its own schema instance so tool exporters inline the clock
// instead of referencing a sibling anyOf branch, which strict providers reject.
const clockTime = () => z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const scheduledClockTimeSchema = clockTime();
export const scheduledTriggerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('once'), time: clockTime(), date: z.string().date() }),
  z.strictObject({ kind: z.literal('hourly'), minutes: integers(0, 59) }),
  z.strictObject({ kind: z.literal('daily'), time: clockTime() }),
  z.strictObject({ kind: z.literal('weekly'), time: clockTime(), weekdays: integers(0, 6) }),
  z.strictObject({ kind: z.literal('monthly'), time: clockTime(), monthDays: integers(1, 31) })
]);
export const scheduledTriggerLimit = 1024;
export const automationTimeTriggersSchema = z
  .array(scheduledTriggerSchema)
  .max(scheduledTriggerLimit);
export const scheduledTriggersSchema = z
  .array(scheduledTriggerSchema)
  .min(1)
  .max(scheduledTriggerLimit);
export type ScheduledTrigger = z.infer<typeof scheduledTriggerSchema>;

export const scheduledPreviewFields = {
  taskId: z.string().min(1).max(512).optional(),
  triggers: scheduledTriggersSchema.optional(),
  suggestTime: scheduledClockTimeSchema.optional()
};

export const scheduledTaskIdSchema = z.string().min(1).max(512);
export const scheduledTaskRevisionSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const scheduledTaskTargetKindSchema = z.enum([
  'existing',
  'newSession',
  'conversation',
  'unbound'
]);
export type ScheduledTaskTargetKind = z.infer<typeof scheduledTaskTargetKindSchema>;
export const scheduledTaskStateSchema = z.enum(['scheduled', 'paused', 'finished', 'unbound']);
export const automationWebhookChannelSchema = z.enum(['github', 'gitlab']);
export type AutomationWebhookChannel = z.infer<typeof automationWebhookChannelSchema>;
// A delivery may carry a complete locator, never fragments that invite guessing a revision.
const webhookRevision = {
  repository: z
    .string()
    .max(255)
    .regex(/^[\w.-]+(?:\/[\w.-]+)+$/)
    .refine((path) => !path.split('/').some((segment) => segment === '.' || segment === '..')),
  sha: z.string().regex(/^(?!0+$)[a-fA-F0-9]{40}(?:[a-fA-F0-9]{24})?$/)
};
const requestNumber = z.number().int().positive().safe();
export const webhookTargetSchema = z.discriminatedUnion('event', [
  z.strictObject({ ...webhookRevision, event: z.literal('push') }),
  z.strictObject({
    ...webhookRevision,
    event: z.literal('pull_request'),
    number: requestNumber,
    action: z.enum([
      'opened',
      'synchronize',
      'reopened',
      'closed',
      'edited',
      'ready_for_review',
      'converted_to_draft',
      'review_requested',
      'review_request_removed',
      'assigned',
      'unassigned',
      'labeled',
      'unlabeled',
      'locked',
      'unlocked',
      'milestoned',
      'demilestoned',
      'auto_merge_enabled',
      'auto_merge_disabled',
      'enqueued',
      'dequeued'
    ])
  }),
  z.strictObject({
    ...webhookRevision,
    event: z.literal('merge_request'),
    number: requestNumber,
    action: z.enum([
      'open',
      'update',
      'reopen',
      'close',
      'merge',
      'approved',
      'unapproved',
      'approval',
      'unapproval'
    ])
  })
]);
export type WebhookTarget = z.infer<typeof webhookTargetSchema>;
export const automationWebhookDeliverySchema = z.strictObject({
  taskId: scheduledTaskIdSchema,
  workspaceId: scheduledTaskIdSchema,
  generation: scheduledTaskRevisionSchema,
  channel: automationWebhookChannelSchema,
  target: webhookTargetSchema.optional(),
  verificationOnly: z.literal(true).optional(),
  deliveryId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/)
});
export type AutomationWebhookDelivery = z.infer<typeof automationWebhookDeliverySchema>;
export type ScheduledTaskState = z.infer<typeof scheduledTaskStateSchema>;

export const scheduledTaskFields = {
  name: z.string().trim().min(1).max(160).describe('Short name for this task.'),
  objective: z
    .string()
    .trim()
    .min(1)
    .max(20_000)
    .describe(
      'Instructions to execute at each trigger, not instructions to configure the schedule.'
    ),
  triggers: scheduledTriggersSchema.describe(
    'In the task time zone (Node time zone on creation). Hourly takes minutes 0–59 instead of time. Other entries take one HH:mm. Once requires a concrete date. Weekdays are 0 (Sunday) to 6 (Saturday).'
  )
};
export const scheduledTaskFieldsSchema = z.strictObject(scheduledTaskFields);
export const scheduledTaskPatchSchema = scheduledTaskFieldsSchema
  .partial()
  .refine((patch) => Object.keys(patch).length > 0);

export const scheduledNewSessionSchema = z.strictObject({
  runner: z.enum(['mar-agent', 'codex', 'claude-code', 'opencode']),
  model: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('default') }),
    z.strictObject({ kind: z.literal('fixed'), modelId: z.string().trim().min(1).max(256) })
  ]),
  effort: z.string().trim().min(1).max(32).optional()
});
export const scheduledTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('existing'), sessionId: scheduledTaskIdSchema }),
  scheduledNewSessionSchema.extend({ kind: z.literal('newSession') })
]);
export type ScheduledNewSession = z.infer<typeof scheduledNewSessionSchema>;
export type ScheduledTarget = z.infer<typeof scheduledTargetSchema>;

export const automationWriteSchema = z.object({
  ...scheduledTaskFields,
  triggers: automationTimeTriggersSchema,
  enabled: z.boolean().optional(),
  notifyOnTerminal: z.boolean().optional(),
  graceMinutes: z.number().int().min(0).max(60).optional(),
  webhookContextEnabled: z.boolean().optional(),
  webhookEnabled: z.boolean().optional()
});
export const automationPatchSchema = automationWriteSchema
  .extend({ target: scheduledTargetSchema })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0);
const limit = z.number().int().min(1).max(30).optional();
const taskId = scheduledTaskIdSchema.describe('Task ID returned by create or list.');
export const automationRunsBeforeSchema = z
  .union([
    z.number().int().nonnegative().safe(),
    z.strictObject({
      dueAt: z.number().int().nonnegative().safe(),
      occurrenceId: z.string().uuid()
    })
  ])
  .describe('Pass nextBefore from the previous response unchanged, or supply a timestamp cutoff.');
export type AutomationRunsBefore = z.infer<typeof automationRunsBeforeSchema>;
export const scheduleToolInputs = {
  list: z.strictObject({ cursor: z.string().min(1).max(4096).optional(), limit }),
  get: z.strictObject({ taskId }),
  create: scheduledTaskFieldsSchema,
  update: z.strictObject({
    taskId,
    expectedRevision: scheduledTaskRevisionSchema,
    patch: scheduledTaskPatchSchema
  }),
  runs: z.strictObject({ taskId, before: automationRunsBeforeSchema.optional(), limit })
};
