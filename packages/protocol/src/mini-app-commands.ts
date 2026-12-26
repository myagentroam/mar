import { wireInteger } from './wire-values.js';
import { z } from 'zod';
import { miniAppVersionSchema } from './mini-apps.js';
export const miniAppsApiVersion = 2;
export const marappEndpoint = '/api/node/mini-apps/command';
const id = z.guid();
export const miniAppArtifactSchema = z.object({
  appId: id,
  snapshotId: id,
  version: miniAppVersionSchema.optional(),
  name: z.string().max(512).optional(),
  description: z.string().max(2048).optional(),
  app: z.boolean().optional(),
  extension: z.boolean().optional(),
  widget: z.boolean().optional()
});
export type MiniAppArtifactReference = z.infer<typeof miniAppArtifactSchema>;
const key = z.string().min(1).max(512);
const revision = z.number().int().nonnegative().safe();
/** Chat supplies metadata and reviewed pointers. Never accept a caller-selected principal. */
export const miniAppCommandSchema = z.union([
  z.strictObject({
    action: z.literal('callback'),
    deliveryId: id,
    status: z.enum(['success', 'failed']),
    data: z.unknown().optional(),
    error: z.string().max(4096).optional()
  }),
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('info'), appId: id, snapshotId: id.optional() }),
  z.strictObject({ action: z.literal('download'), appId: id, snapshotId: id.optional() }),
  z.strictObject({
    action: z.literal('upload'),
    creationId: id
  }),
  z.strictObject({
    action: z.literal('upload'),
    appId: id,
    expectedDraftSnapshotId: id,
    adaptToCurrent: z.boolean().optional()
  }),
  z.strictObject({
    action: z.literal('publish'),
    appId: id,
    snapshotId: id,
    expectedPublishedSnapshotId: id.nullable()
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
export const marappRequestSchema = z.strictObject({
  userId: wireInteger.positive(),
  conversationId: z.string().min(1).max(256),
  templateId: z.string().min(1).max(256),
  command: miniAppCommandSchema
});
export type MarappRequest = z.infer<typeof marappRequestSchema>;

export const miniAppDeliveryHintSchema = z.strictObject({
  appId: id,
  deliveryId: id,
  deadline: z.number().int().safe(),
  callback: z.boolean(),
  recover: z.boolean().optional()
});
export type MiniAppDeliveryHint = z.infer<typeof miniAppDeliveryHintSchema>;
