import { wireInteger } from './wire-values.js';
import { z } from 'zod';
const id = z.string().min(1).max(256);
const uuid = z.guid();
export const operatorTargetSchema = z.union([
  z.strictObject({ nodeId: id, workspaceId: id, sessionId: id }),
  z.strictObject({ nodeId: id, conversationId: id })
]);
export type OperatorTarget = z.infer<typeof operatorTargetSchema>;
export const operatorBindingSchema = z.strictObject({
  bindingId: uuid,
  userId: wireInteger.positive(),
  target: operatorTargetSchema
});
export type OperatorBinding = z.infer<typeof operatorBindingSchema>;
const locator = { ref: id.optional(), selector: z.string().min(1).max(2048).optional() };
export const operatorCommandSchema = z.union([
  z.strictObject({ action: z.enum(['describe', 'snapshot', 'console', 'network']) }),
  z
    .strictObject({
      action: z.literal('screenshot'),
      ...locator,
      clip: z
        .tuple([
          z.number().finite(),
          z.number().finite(),
          z.number().positive().finite(),
          z.number().positive().finite()
        ])
        .optional()
    })
    .refine((v) => [v.ref, v.selector, v.clip].filter((value) => value !== undefined).length <= 1),
  z.strictObject({ action: z.literal('evaluate'), script: z.string().min(1).max(65536) }),
  z
    .strictObject({
      action: z.enum(['inspect', 'click', 'fill', 'focus', 'scroll', 'waitFor']),
      ...locator,
      value: z.string().max(32768).optional(),
      styles: z.array(id).max(48).optional(),
      x: z.number().finite().optional(),
      y: z.number().finite().optional(),
      timeout: z.number().int().min(1).max(20000).optional()
    })
    .refine((v) => !!v.ref !== !!v.selector && (v.action !== 'fill' || v.value !== undefined)),
  z.strictObject({ action: z.literal('extension.preview'), appId: uuid, snapshotId: uuid }),
  z.strictObject({ action: z.literal('extension.stop'), appId: uuid, instanceId: uuid })
]);
export type OperatorCommand = z.infer<typeof operatorCommandSchema>;
export const operatorRequestSchema = operatorBindingSchema.extend({
  requestId: uuid,
  runId: id,
  command: operatorCommandSchema
});
export type OperatorRequest = z.infer<typeof operatorRequestSchema>;
export const operatorReplySchema = z.strictObject({
  bindingId: uuid,
  requestId: uuid,
  result: z.unknown().optional(),
  error: z.strictObject({ code: id, message: z.string().max(1024) }).optional()
});
export type OperatorReply = z.infer<typeof operatorReplySchema>;
export const operatorLimit = 512 * 1024;
