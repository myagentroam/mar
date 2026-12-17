import { z } from 'zod';

const count = z.number().int().safe().min(0).max(1_000_000);
const durationMs = z.number().int().safe().min(0).max(1_000_000_000);
const duration = z
  .object({
    count,
    totalMs: durationMs,
    maxMs: z.number().int().safe().min(0).max(86_400_000)
  })
  .superRefine((value, context) => {
    if (value.maxMs > value.totalMs)
      context.addIssue({ code: 'custom', path: ['maxMs'], message: 'maxMs exceeds totalMs' });
    if (value.count === 0 && (value.totalMs !== 0 || value.maxMs !== 0))
      context.addIssue({ code: 'custom', path: ['count'], message: 'empty duration must be zero' });
    if (value.count > 0 && value.maxMs === 0 && value.totalMs > 0)
      context.addIssue({
        code: 'custom',
        path: ['maxMs'],
        message: 'positive duration requires maxMs'
      });
  });

const compactReasons = z.object({
  compact_failed: count.optional(),
  cancelled: count.optional()
});
const titleReasons = z.object({
  generation: count.optional(),
  invalid_title: count.optional(),
  persistence: count.optional(),
  cancelled: count.optional(),
  condition_miss: count.optional()
});

function metric<R extends z.ZodType>(reasons: R) {
  return z
    .object({
      success: count,
      failure: count,
      skip: count,
      reasons: reasons.optional(),
      duration: duration.optional()
    })
    .superRefine((value, context) => {
      const reasonCounts = Object.values(value.reasons ?? {}).filter(
        (entry): entry is number => entry !== undefined
      );
      if (reasonCounts.reduce((total, entry) => total + entry, 0) > value.failure + value.skip)
        context.addIssue({
          code: 'custom',
          path: ['reasons'],
          message: 'reason counts exceed failure and skip totals'
        });
      if (value.duration !== undefined && value.duration.count > value.success + value.failure)
        context.addIssue({
          code: 'custom',
          path: ['duration', 'count'],
          message: 'duration count exceeds completed outcomes'
        });
    });
}

/** Bounded, identity-free Node observations for MAR Agent Compact and automatic titles. */
export const systemStatusDeltaSchema = z.object({
  sequence: z.number().int().safe().positive().max(Number.MAX_SAFE_INTEGER),
  gap: z.boolean(),
  metrics: z.object({
    compact: metric(compactReasons),
    title: metric(titleReasons)
  })
});

export type SystemStatusDelta = z.infer<typeof systemStatusDeltaSchema>;
