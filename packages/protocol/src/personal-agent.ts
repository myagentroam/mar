import { z } from 'zod';

const id = z.string().min(1).max(160);
const query = z.string().trim().min(1).max(256);
const workspace = { nodeId: id, workspaceId: id };
const session = { ...workspace, sessionId: id };
/** The host translates argv to a closed set of operations. No shell, credentials or raw RPC. */
export const personalAgentCommandSchema = z
  .discriminatedUnion('action', [
    z.strictObject({ action: z.literal('nodes') }),
    z.strictObject({
      action: z.literal('workspaces'),
      nodeId: id.optional(),
      query: query.optional()
    }),
    z.strictObject({
      action: z.literal('list'),
      ...workspace,
      query: query.optional(),
      cursor: z.string().max(2048).optional()
    }),
    z.strictObject({ action: z.literal('view'), ...session }),
    z.strictObject({ action: z.literal('approval.show'), ...session, runId: id, approvalId: id }),
    z.strictObject({
      action: z.literal('approval.decide'),
      ...session,
      runId: id,
      approvalId: id,
      decision: z.enum(['approve', 'reject'])
    }),
    z.strictObject({ action: z.literal('search'), ...workspace, sessionId: id.optional(), query }),
    z.strictObject({
      action: z.literal('history'),
      ...session,
      messageRef: z.string().min(1).max(2048).optional(),
      turnId: id.optional(),
      clientMessageId: id.optional()
    })
  ])
  .refine(
    (value) =>
      value.action !== 'history' ||
      [value.messageRef, value.turnId, value.clientMessageId].filter(Boolean).length === 1
  );
const turnAddress = { view: z.literal('turn'), workspaceId: id, sessionId: id };
export const personalAgentTurnSchema = z.union([
  z.object({
    ...turnAddress,
    status: z.literal('UNKNOWN'),
    turnId: id.optional(),
    clientMessageId: id.optional()
  }),
  z.object({ ...turnAddress, status: z.literal('QUEUED'), clientMessageId: id }),
  z.object({
    ...turnAddress,
    status: z.enum([
      'PREPARING',
      'RUNNING',
      'SUCCEEDED',
      'FAILED',
      'CANCELLED',
      'INTERRUPTED',
      'LOST'
    ]),
    turnId: id,
    clientMessageId: id.optional(),
    text: z.string().max(8192),
    truncated: z.boolean()
  })
]);
export const personalAgentRequestSchema = z.object({
  userId: z.number().int().positive(),
  conversationId: id,
  source: z.enum(['MANUAL', 'SCHEDULED']),
  revision: z.number().int().positive(),
  command: personalAgentCommandSchema
});
export type PersonalAgentCommand = z.infer<typeof personalAgentCommandSchema>;
export type PersonalAgentRequest = z.infer<typeof personalAgentRequestSchema>;
