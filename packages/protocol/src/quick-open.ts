import { wireInteger } from './wire-values.js';
import { z } from 'zod';
import { sessionGroupSchema } from './session-group.js';

export const QUICK_OPEN_SCORE = {
  exact: 1000,
  prefix: 700,
  substring: 500,
  subsequence: 100
} as const;
export const QUICK_OPEN_SESSION_LIMIT = 100;
export const QUICK_OPEN_SESSION_QUERY_LIMIT = 160;

export const quickOpenSessionQuerySchema = z
  .object({
    view: z.literal('quick-open'),
    workspaceId: z.string().min(1).max(128),
    sessionGroup: sessionGroupSchema.optional(),
    discovery: z.literal('settle').optional(),
    query: z.string().trim().min(1).max(QUICK_OPEN_SESSION_QUERY_LIMIT),
    untitled: z.string().trim().min(1).max(128)
  })
  .strict();
export const quickOpenSessionResultSchema = z
  .object({
    matches: z
      .array(
        z.object({
          id: z.string().min(1),
          title: z.string().min(1),
          runner: z.string().min(1),
          score: wireInteger.nonnegative()
        })
      )
      .max(QUICK_OPEN_SESSION_LIMIT),
    partial: z.boolean(),
    // Only an unfinished discovery can be joined. A failed Runner is partial but final.
    pending: z.literal(true).optional(),
    truncated: z.boolean()
  })
  .refine(({ pending, partial }) => !pending || partial, {
    message: 'Pending discovery requires a partial result.',
    path: ['pending']
  });

export type QuickOpenSessionResult = z.infer<typeof quickOpenSessionResultSchema>;

/** Resolve explicit titles before the caller applies its localized placeholder. */
export function sessionDisplayTitle(session: {
  readonly customTitle?: string | null;
  readonly runnerTitle?: string | null;
}): string | undefined {
  const custom = session.customTitle?.trim();
  if (custom) return custom;
  const title = session.runnerTitle?.trim();
  return !title || title === 'Untitled session' || title.toLocaleLowerCase() === 'new session'
    ? undefined
    : title;
}

function subsequence(value: string, term: string): boolean {
  let cursor = 0;
  for (const character of term) {
    const index = value.indexOf(character, cursor);
    if (index < 0) return false;
    cursor = index + 1;
  }
  return true;
}

function termScore(value: string, term: string): number | undefined {
  if (value === term) return QUICK_OPEN_SCORE.exact;
  if (value.startsWith(term)) return QUICK_OPEN_SCORE.prefix;
  if (value.includes(term)) return QUICK_OPEN_SCORE.substring;
  return subsequence(value, term) ? QUICK_OPEN_SCORE.subsequence : undefined;
}

/** Node ranks before truncating; Web must use the same weights for the combined list. */
export function quickOpenScorer(query: string) {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  return (values: readonly string[]): number | undefined => {
    if (terms.length === 0) return 0;
    const normalized = values.map((value) => value.toLocaleLowerCase());
    let score = 0;
    for (const term of terms) {
      let best = 0;
      for (const value of normalized) best = Math.max(best, termScore(value, term) ?? 0);
      if (!best) return undefined;
      score += best;
    }
    return score;
  };
}
