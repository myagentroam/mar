import { wireInteger } from './wire-values.js';
import { miniAppDeliveryHintSchema } from './mini-app-commands.js';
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

export const projectContextSchema = z.object({
  name: z.string().min(1).max(256),
  summary: z.string().max(8000).optional()
});
export type ProjectContext = z.infer<typeof projectContextSchema>;
const conversationWebSchema = z.object({
  locale: z.enum(['zh-CN', 'en-US']),
  origin: z
    .string()
    .max(2048)
    .refine((value) => {
      const url = URL.parse(value);
      return (
        url !== null &&
        (url.protocol === 'http:' || url.protocol === 'https:') &&
        url.origin === value
      );
    })
    .optional()
});
export type ConversationWeb = z.infer<typeof conversationWebSchema>;

export const preparedExecutionSchema = z.object({
  connectors: preparedConnectorsSchema.optional(),
  model: preparedModelSchema.optional(),
  environment: z.record(z.string(), z.string()).optional(),
  projectContext: projectContextSchema.optional(),
  memory: preparedMemorySchema.optional(),
  personalInstructions: z.unknown().optional(),
  gitConfiguration: z.unknown().optional(),
  marctl: z.object({ bindingId: z.guid(), token: marctlUserTokenSchema }).optional(),
  usageGrant: modelUsageGrantSchema.optional(),
  dispatchHints: z
    .object({
      searchBackendAvailable: z.boolean().optional(),
      browserUseEnabled: z.boolean().optional(),
      startSource: z
        .string()
        .regex(/^[a-f0-9]{64}$/u)
        .optional(),
      delegatedWork: delegatedWorkSchema.optional(),
      workWake: workWakeSchema.optional(),
      miniAppDelivery: miniAppDeliveryHintSchema.optional(),
      queueSource: conversationWorkSourceSchema.optional(),
      personalAgentRevision: wireInteger.positive().optional(),
      consumedMemoryVersion: wireInteger.nonnegative().optional(),
      conversationDirectoryBaseline: conversationDirectoryBaselineSchema.optional(),
      conversationOwnerProbe: z.boolean().optional(),
      conversationWeb: conversationWebSchema.optional(),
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
