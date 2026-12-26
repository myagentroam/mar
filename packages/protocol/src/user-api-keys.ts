import { wireInteger } from './wire-values.js';
import { z } from 'zod';

/** A key grants only named operations. Extending a business never broadens existing keys. */
export const connectorKeyOperations = ['manage'] as const;
export const userApiKeyMetadataSchema = z
  .object({
    connectors: z
      .array(z.enum(connectorKeyOperations))
      .max(connectorKeyOperations.length)
      .refine((ops) => new Set(ops).size === ops.length)
      .optional()
  })
  .strict();
export type UserApiKeyMetadata = z.infer<typeof userApiKeyMetadataSchema>;
export const userApiKeyCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    expiresAt: z.number().int().positive().safe().nullable(),
    metadata: userApiKeyMetadataSchema
  })
  .strict();
export type UserApiKeyCreate = z.infer<typeof userApiKeyCreateSchema>;
export const userApiKeySchema = userApiKeyCreateSchema.extend({
  id: z.guid(),
  createdAt: wireInteger,
  revokedAt: wireInteger.nullable()
});
export type UserApiKey = z.infer<typeof userApiKeySchema>;
export const issuedUserApiKeySchema = z.object({
  key: userApiKeySchema,
  secret: z.string().min(1)
});
