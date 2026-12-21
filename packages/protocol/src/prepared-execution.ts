import {
  conversationWorkSourceSchema,
  delegatedWorkSchema,
  workWakeSchema
} from './personal-agent.js';
import { preparedMemorySchema } from './memory.js';
import { preparedConnectorsSchema } from './connectors.js';
import { z } from 'zod';
import { marctlUserTokenSchema } from './marctl-execution-credential.js';
import { modelUsageGrantSchema } from './model-usage.js';

// Strip unknown additions at the relay boundary. Model, instruction and Git values retain their
// existing domain validation; moving them into this envelope does not change their contracts.
const preparedModelSchema = z.object({
  selected: z.unknown().optional(),
  catalog: z.unknown().optional(),
  compact: z.unknown().optional(),
  runtimeScopeId: z.unknown().optional()
});

export const conversationDirectoryBaselineSchema = z.object({
  templateId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/),
  sourceVersion: z.number().int().positive().safe()
});
export type ConversationDirectoryBaseline = z.infer<typeof conversationDirectoryBaselineSchema>;

export const preparedExecutionSchema = z.object({
  connectors: preparedConnectorsSchema.optional(),
  model: preparedModelSchema.optional(),
  environment: z.record(z.string(), z.string()).optional(),
  temporarySecrets: z
    .array(
      z.object({
        temporaryId: z.string().uuid(),
        name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u),
        value: z.string().min(1).max(16384),
        expiresAt: z.number().int().positive().safe()
      })
    )
    .max(128)
    .optional(),
  memory: preparedMemorySchema.optional(),
  personalInstructions: z.unknown().optional(),
  gitConfiguration: z.unknown().optional(),
  marctl: z.object({ bindingId: z.string().uuid(), token: marctlUserTokenSchema }).optional(),
  usageGrant: modelUsageGrantSchema.optional(),
  dispatchHints: z
    .object({
      searchBackendAvailable: z.boolean().optional(),
      browserUseEnabled: z.boolean().optional(),
      delegatedWork: delegatedWorkSchema.optional(),
      workWake: workWakeSchema.optional(),
      queueSource: conversationWorkSourceSchema.optional(),
      personalAgentRevision: z.number().int().positive().optional(),
      consumedMemoryVersion: z.number().int().nonnegative().optional(),
      conversationDirectoryBaseline: conversationDirectoryBaselineSchema.optional(),
      conversationOwnerProbe: z.boolean().optional(),
      intelligentUi: z.boolean().optional()
    })
    .optional()
});

export type PreparedExecution = z.infer<typeof preparedExecutionSchema>;

export function isWorkspaceSessionExecution(operation: string): boolean {
  return (
    operation === 'session.start' ||
    operation === 'session.message' ||
    operation === 'session.command.execute'
  );
}
