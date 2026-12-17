import type { AgentEvent } from '@myagentroam/agent';

const MAX_ACTIVE_COMPACTIONS = 128;

export type MarAgentStatusMetric = 'compact' | 'title';
export type MarAgentStatusOutcome = 'success' | 'failure' | 'skip';
export type MarAgentStatusReason =
  | 'compact_failed'
  | 'cancelled'
  | 'generation'
  | 'invalid_title'
  | 'persistence'
  | 'condition_miss';
export type MarAgentStatusRecorder = (
  metric: MarAgentStatusMetric,
  outcome: MarAgentStatusOutcome,
  reason?: MarAgentStatusReason,
  durationMs?: number
) => void;

/** Both title paths classify the final conditional write, not the model response. */
export function startMarAgentTitleObservation(record: MarAgentStatusRecorder | undefined) {
  const startedAt = performance.now();
  return (result: 'saved' | Exclude<MarAgentStatusReason, 'compact_failed'>) => {
    const outcome =
      result === 'saved'
        ? 'success'
        : result === 'cancelled' || result === 'condition_miss'
          ? 'skip'
          : 'failure';
    try {
      record?.(
        'title',
        outcome,
        result === 'saved' ? undefined : result,
        performance.now() - startedAt
      );
    } catch {
      /* Diagnostic failure must not alter persistence or usage release. */
    }
  };
}

/** Observe only live Compact terminal events; temporary IDs are never included in the report. */
export function observeMarAgentCompactEvent(
  event: AgentEvent,
  starts: Map<string, number>,
  record: MarAgentStatusRecorder,
  now = performance.now()
): void {
  if (
    event.type !== 'context.compacting' &&
    event.type !== 'context.compacted' &&
    event.type !== 'context.compact_failed'
  )
    return;
  const key = `${event.executionId}:${event.compactionId}`;
  if (event.type === 'context.compacting') {
    if (event.stage === 'GENERATING') {
      if (!starts.has(key) && starts.size >= MAX_ACTIVE_COMPACTIONS) {
        const oldest = starts.keys().next().value;
        if (oldest !== undefined) starts.delete(oldest);
      }
      starts.set(key, now);
    }
    return;
  }
  const startedAt = starts.get(key);
  starts.delete(key);
  const duration = startedAt === undefined ? undefined : Math.max(0, Math.floor(now - startedAt));
  try {
    if (event.type === 'context.compacted') record('compact', 'success', undefined, duration);
    else if (event.type === 'context.compact_failed' && event.cancelled === true)
      record('compact', 'skip', 'cancelled', duration);
    else record('compact', 'failure', 'compact_failed', duration);
  } catch {
    // Diagnostics must never alter the Agent event or execution path.
  }
}
