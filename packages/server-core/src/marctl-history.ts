import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  workStartReceiptSchema,
  marctlHistorySearchInputSchema,
  marctlHistorySearchPageSchema,
  marctlHistoryQuerySchema,
  marctlHistoryWindowSchema,
  sessionHistoryWindowInputSchema
} from '@myagentroam/protocol';
import type { MarctlCredentialSource } from './marctl-user-credentials.js';

export const historyPageFields = {
  cursor: z.string().max(4096).optional(),
  limit: z.number().int().min(1).max(100).optional()
};
export const historyPageCommandSchema = z.strictObject({
  action: z.literal('history'),
  sessionId: z.string().min(1).max(512),
  ...historyPageFields,
  cite: z.number().int().positive().optional()
});
export const historySearchCommandSchema = z.strictObject({
  action: z.literal('search'),
  query: marctlHistoryQuerySchema,
  sessionId: marctlHistorySearchInputSchema.shape.sessionId,
  scan: z
    .object(marctlHistorySearchInputSchema.shape.scan.shape)
    .extend({
      id: z.string().regex(/^[0-9a-f]{32}$/u)
    })
    .strict()
    .refine(({ offset, cancel }) => !cancel || offset === undefined)
});

export const historyWindowCommandSchema = z
  .object(sessionHistoryWindowInputSchema.shape)
  .omit({ workspaceId: true, cursor: true })
  .extend({
    action: z.literal('history.window'),
    cite: z.literal(true).optional(),
    query: marctlHistoryQuerySchema.optional()
  })
  .strict();

type HistoryRelay = (
  operation: string,
  data: Record<string, unknown>,
  timeoutMs: number
) => Promise<unknown>;

export function readStartReceipt(raw: unknown, clientMessageId: string) {
  return { ...projection(workStartReceiptSchema, raw), clientMessageId };
}

const citationSchema = z.object({
  title: z.string().max(256),
  segmentId: z.string().min(1).max(256),
  itemId: z.string().min(1).max(128),
  queryMatched: z.boolean().optional(),
  timestamp: z.number().int().nonnegative().nullable()
});
// Never fall back to a raw page from an older Node. Only the selected public anchor may pass.
export async function relayHistoryCitation(
  body: z.infer<typeof historyWindowCommandSchema> | z.infer<typeof historyPageCommandSchema>,
  call: HistoryRelay
) {
  const { action, ...request } = body;
  const result =
    action === 'history'
      ? await call(
          'session.turns.list',
          { ...request, unit: 'SEGMENT', limit: body.limit ?? 10 },
          30000
        )
      : await call('session.history.window', { ...request, view: 'marctl' }, 30000);
  const hit = projection(citationSchema, result);
  if (
    body.action === 'history.window' &&
    body.query !== undefined &&
    hit.queryMatched === undefined
  )
    throw Error('NODE_RESPONSE_INVALID');
  if (
    body.action === 'history.window' &&
    body.segmentId !== undefined &&
    (body.segmentId !== hit.segmentId || body.itemId !== hit.itemId)
  )
    throw Error('NODE_RESPONSE_INVALID');
  return hit;
}

/** Map CLI history requests to the Node projections after the session route authorizes the caller. */
export async function relayHistorySearch(
  { action: _, query, sessionId, scan }: z.infer<typeof historySearchCommandSchema>,
  identity: {
    userId: number;
    sessionHash: string;
    caller: MarctlCredentialSource;
    workspaceId: string;
  },
  call: HistoryRelay
) {
  // A client-chosen ID must not consume another caller's scan or reuse a different Session's scan.
  const id = createHash('sha256')
    .update(
      JSON.stringify([
        identity.sessionHash,
        identity.userId,
        identity.caller,
        identity.workspaceId,
        sessionId,
        scan.id
      ])
    )
    .digest('hex');
  const result = await call(
    'workspace.sessions.history.search',
    {
      view: 'marctl',
      query,
      sessionId,
      scan: { ...scan, id }
    },
    30_000
  );
  const { matches, partial, scan: progress } = projection(marctlHistorySearchPageSchema, result);
  if (sessionId !== undefined && matches.some((hit) => hit.sessionId !== sessionId))
    throw new Error('NODE_RESPONSE_INVALID');
  return { matches, partial, scan: progress };
}

export async function relayHistoryWindow(
  { action: _, ...anchorRequest }: z.infer<typeof historyWindowCommandSchema>,
  sessionId: string,
  call: HistoryRelay
) {
  const result = await call(
    'session.history.window',
    { ...anchorRequest, view: 'marctl', sessionId },
    30_000
  );
  const { anchor, messages, queryMatched } = projection(marctlHistoryWindowSchema, result);
  if (anchorRequest.query !== undefined && queryMatched === undefined)
    throw new Error('NODE_RESPONSE_INVALID');
  if (
    anchorRequest.segmentId !== undefined &&
    (anchor.segmentId !== anchorRequest.segmentId || anchor.itemId !== anchorRequest.itemId)
  )
    throw new Error('NODE_RESPONSE_INVALID');
  const position = messages.findIndex(
    ({ segmentId, itemId }) => segmentId === anchor.segmentId && itemId === anchor.itemId
  );
  if (position < 0 || position > 3 || messages.length - position > 4)
    throw new Error('NODE_RESPONSE_INVALID');
  return {
    sessionId,
    anchor,
    messages,
    ...(anchorRequest.query === undefined ? {} : { queryMatched })
  };
}

function projection<T>(schema: z.ZodType<T>, result: unknown): T {
  const parsed = schema.safeParse(result);
  if (!parsed.success) throw new Error('NODE_RESPONSE_INVALID');
  return parsed.data;
}
