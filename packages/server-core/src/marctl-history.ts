import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  marctlHistorySearchInputSchema,
  marctlHistorySearchPageSchema,
  marctlHistoryQuerySchema,
  marctlHistoryWindowSchema,
  sessionHistoryWindowInputSchema
} from '@myagentroam/protocol';
import type { MarctlCredentialSource } from './marctl-user-credentials.js';

export const historySearchCommandSchema = z.strictObject({
  action: z.literal('search'),
  query: marctlHistoryQuerySchema,
  sessionId: marctlHistorySearchInputSchema.shape.sessionId,
  scan: marctlHistorySearchInputSchema.shape.scan
    .innerType()
    .extend({
      id: z.string().regex(/^[0-9a-f]{32}$/u)
    })
    .strict()
    .refine(({ offset, cancel }) => !cancel || offset === undefined)
});

export const historyWindowCommandSchema = sessionHistoryWindowInputSchema
  .innerType()
  .omit({ workspaceId: true, cursor: true })
  .extend({ action: z.literal('history.window'), query: marctlHistoryQuerySchema.optional() })
  .strict();

type HistoryRelay = (
  operation: string,
  data: Record<string, unknown>,
  timeoutMs: number
) => Promise<unknown>;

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
  // Older Nodes can ignore the optional input but cannot acknowledge a focused read.
  if (anchorRequest.query !== undefined && queryMatched === undefined)
    throw new Error('CAPABILITY_VERSION_UNSUPPORTED');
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
  if (
    result === null ||
    typeof result !== 'object' ||
    !('view' in result) ||
    result.view !== 'marctl'
  )
    throw new Error('CAPABILITY_VERSION_UNSUPPORTED');
  const parsed = schema.safeParse(result);
  if (!parsed.success) throw new Error('NODE_RESPONSE_INVALID');
  return parsed.data;
}
