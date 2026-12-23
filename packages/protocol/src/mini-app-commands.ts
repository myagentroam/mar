import { z } from 'zod';
import { miniAppLimits } from './mini-apps.js';
const id = z.string().uuid();
export const miniAppArtifactSchema = z.object({
  appId: id,
  snapshotId: id,
  name: z.string().max(512).optional(),
  description: z.string().max(2048).optional(),
  widget: z.boolean().optional()
});
export type MiniAppArtifactReference = z.infer<typeof miniAppArtifactSchema>;
const files = z
  .array(
    z.strictObject({
      path: z.string().min(1).max(miniAppLimits.path),
      content: z.string(),
      encoding: z.enum(['utf8', 'base64']).optional()
    })
  )
  .min(1)
  .max(miniAppLimits.files);
const key = z.string().min(1).max(512);
const revision = z.number().int().nonnegative().safe();
/** Chat supplies code and reviewed pointers. Never accept a caller-selected principal. */
export const miniAppCommandSchema = z.union([
  z.strictObject({
    action: z.literal('callback'),
    deliveryId: id,
    status: z.enum(['success', 'failed']),
    data: z.unknown().optional(),
    error: z.string().max(4096).optional()
  }),
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('read'), appId: id, snapshotId: id.optional() }),
  z.strictObject({
    action: z.literal('save'),
    organizationId: z.number().int().positive().optional(),
    files
  }),
  z.strictObject({
    action: z.literal('save'),
    appId: id,
    expectedDraftSnapshotId: id,
    adaptToCurrent: z.boolean().optional(),
    files
  }),
  z.strictObject({
    action: z.literal('publish'),
    appId: id,
    snapshotId: id,
    expectedPublishedSnapshotId: id.nullable(),
    audience: z.enum(['members', 'managers']).optional(),
    expectedAudience: z.enum(['members', 'managers']).optional()
  }),
  z.strictObject({
    action: z.literal('preview'),
    appId: id,
    snapshotId: id,
    surface: z.enum(['widget', 'standalone']).optional()
  }),
  z.strictObject({ action: z.literal('data.get'), appId: id, key }),
  z.strictObject({
    action: z.literal('data.list'),
    appId: id,
    prefix: z.string().optional(),
    order: z.enum(['asc', 'desc']).optional(),
    limit: z.number().int().positive().max(200).optional(),
    includeValues: z.boolean().optional(),
    cursor: z.string().max(4096).optional()
  }),
  z.strictObject({
    action: z.literal('data.set'),
    appId: id,
    key,
    ifRevision: revision,
    value: z.unknown().refine((v) => v !== undefined)
  }),
  z.strictObject({ action: z.literal('data.delete'), appId: id, key, ifRevision: revision })
]);
export type MiniAppCommand = z.infer<typeof miniAppCommandSchema>;
export const miniAppToolRequestSchema = z.strictObject({
  userId: z.number().int().positive(),
  conversationId: z.string().min(1).max(256),
  templateId: z.string().min(1).max(256),
  creationId: id.optional(),
  command: miniAppCommandSchema
});
export type MiniAppToolRequest = z.infer<typeof miniAppToolRequestSchema>;

export const miniAppDeliveryHintSchema = z.strictObject({
  appId: id,
  deliveryId: id,
  deadline: z.number().int().safe(),
  callback: z.boolean(),
  recover: z.boolean().optional()
});
export type MiniAppDeliveryHint = z.infer<typeof miniAppDeliveryHintSchema>;
