import { z } from 'zod';

// The ticket is shared by model and connector projections without importing the protocol barrel.
const boundedIdentifierSchema = z.string().trim().min(1).max(128);
const nonnegativeSafeIntegerSchema = z.number().int().nonnegative().safe();
const positiveSafeIntegerSchema = z.number().int().positive().safe();
export const connectorSceneSchema = z.enum(['RUN', 'PLAN', 'HOSTED']);
export type ConnectorScene = z.infer<typeof connectorSceneSchema>;
export const connectorTicketBindingSchema = z
  .object({
    instanceId: boundedIdentifierSchema,
    bindingRevision: positiveSafeIntegerSchema,
    scene: connectorSceneSchema,
    conversationId: boundedIdentifierSchema.optional(),
    templateId: boundedIdentifierSchema.optional()
  })
  .strict();
export type ConnectorTicketBinding = z.infer<typeof connectorTicketBindingSchema>;
export const runtimeCredentialTicketSchema = z
  .object({
    userId: positiveSafeIntegerSchema,
    credentialId: boundedIdentifierSchema,
    nodeId: boundedIdentifierSchema,
    workspaceId: boundedIdentifierSchema,
    sessionId: boundedIdentifierSchema.optional(),
    runtimeScopeId: boundedIdentifierSchema,
    allowedModelIds: z.array(boundedIdentifierSchema).min(1).max(64),
    purpose: z.enum(['MODEL', 'IMAGE_GENERATION']).optional(),
    connector: connectorTicketBindingSchema.optional(),
    issuedAt: nonnegativeSafeIntegerSchema,
    expiresAt: positiveSafeIntegerSchema,
    nonce: z.string().min(1).max(128),
    signature: z.string().regex(/^[a-f0-9]{64}$/u)
  })
  .strict()
  .superRefine((ticket, context) => {
    if (new Set(ticket.allowedModelIds).size !== ticket.allowedModelIds.length)
      context.addIssue({
        code: 'custom',
        path: ['allowedModelIds'],
        message: 'allowed model IDs must be unique'
      });
    if (
      ticket.expiresAt <= ticket.issuedAt ||
      ticket.expiresAt - ticket.issuedAt > 24 * 60 * 60 * 1000
    )
      context.addIssue({
        code: 'custom',
        path: ['expiresAt'],
        message: 'runtime credential ticket lifetime is invalid'
      });
  });
export type RuntimeCredentialTicket = z.infer<typeof runtimeCredentialTicketSchema>;
