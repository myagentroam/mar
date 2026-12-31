import { z } from 'zod';

// These opaque keys are replayed verbatim in queue, watch and history projections.
export const clientMessageIdSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim().length > 0);
export const workReasonSchema = z.string().trim().min(1).max(512);
export const runnerNameSchema = z.enum(['codex', 'claude-code', 'opencode', 'mar-agent']);
export const workContentLimit = 100_000;
export const workContentSchema = z.string().max(workContentLimit);
export const workDeliverySchema = z.enum(['SEND', 'QUEUE', 'REPLACE_CURRENT']);
export const workWaitFields = {
  mode: z.enum(['all', 'any']).optional(),
  waitFor: z.enum(['message', 'completion']).optional()
};
export const workWaitMsSchema = z.number().int().min(0).max(300_000);
export const workListFields = {
  query: z.string().max(160).optional(),
  limit: z.number().int().min(1).max(100).optional()
};
// Public model names are narrower than stored profile identifiers on older Network messages.
export const workModelNameSchema = z
  .string()
  .min(1)
  .max(120)
  .refine((value) => !!value.trim());
export const workStartFields = {
  modelId: z.string().min(1).max(512).optional(),
  title: z.string().min(1).max(160).optional(),
  effort: z.string().max(120).optional()
};

const id = z.string().min(1).max(512);
const goal = z
  .union([
    z.object({ objective: z.string().trim().min(1).max(20_000) }).strict(),
    z.object({ clear: z.literal(true) }).strict(),
    z.null()
  ])
  .optional();
export const networkCommandSchema = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('start'),
      input: z
        .object({
          content: workContentSchema.optional(),
          clientMessageId: clientMessageIdSchema.optional(),
          runner: runnerNameSchema.optional(),
          ...workStartFields,
          relation: z.enum(['child', 'peer']).optional(),
          parentSessionId: id.optional(),
          goal
        })
        .strict()
    })
    .strict(),
  z
    .object({
      operation: z.literal('send'),
      input: z
        .object({
          agentId: id,
          content: workContentSchema.optional(),
          clientMessageId: clientMessageIdSchema.optional(),
          deliveryIntent: workDeliverySchema.optional(),
          approval: z
            .object({ approvalId: id, decision: z.enum(['approve', 'reject']) })
            .strict()
            .optional(),
          goal
        })
        .strict()
    })
    .strict(),
  z
    .object({
      operation: z.literal('stop'),
      input: z.object({ agentId: id }).strict()
    })
    .strict(),
  z
    .object({
      operation: z.literal('wait'),
      input: z
        .object({
          agentId: id.optional(),
          agentIds: z.array(id).min(1).max(8).optional(),
          ...workWaitFields,
          waitMs: workWaitMsSchema.optional()
        })
        .strict()
    })
    .strict(),
  z
    .object({
      operation: z.literal('list'),
      input: z
        .object({
          scope: z.enum(['tree', 'active']).optional(),
          ...workListFields
        })
        .strict()
    })
    .strict(),
  z
    .object({
      operation: z.literal('view'),
      input: z
        .object({
          agentId: id,
          includeHistory: z.boolean().optional(),
          cursor: z.string().max(4096).optional(),
          limit: z.number().int().min(1).max(100).optional()
        })
        .strict()
    })
    .strict()
]);
