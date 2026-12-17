import { describe, expect, it, vi } from 'vitest';
import {
  observeMarAgentCompactEvent,
  startMarAgentTitleObservation
} from '../../src/runner/mar-agent/system-status-events.js';

describe('observeMarAgentCompactEvent', () => {
  it('counts only live Compact terminals and reports duration from actual generation', () => {
    const starts = new Map<string, number>();
    const record = vi.fn();
    const base = {
      timestamp: new Date(0).toISOString(),
      eventId: 'event',
      sequence: 1,
      sessionId: 'private',
      executionId: 'private-run'
    };
    observeMarAgentCompactEvent(
      { ...base, type: 'context.compacting', compactionId: 'private-id', stage: 'READY' },
      starts,
      record,
      10
    );
    observeMarAgentCompactEvent(
      { ...base, type: 'context.compacting', compactionId: 'private-id', stage: 'GENERATING' },
      starts,
      record,
      20
    );
    observeMarAgentCompactEvent(
      { ...base, type: 'context.compacted', compactionId: 'private-id' },
      starts,
      record,
      75
    );
    expect(record).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith('compact', 'success', undefined, 55);
    expect(starts.size).toBe(0);
  });

  it('treats explicit cancellation as skip and other terminal failure as failure', () => {
    const starts = new Map<string, number>();
    const record = vi.fn();
    const base = {
      timestamp: new Date(0).toISOString(),
      eventId: 'event',
      sequence: 1,
      sessionId: 'x',
      executionId: 'e'
    };
    observeMarAgentCompactEvent(
      {
        ...base,
        type: 'context.compact_failed',
        compactionId: 'a',
        cancelled: true,
        code: 'CANCELLED'
      },
      starts,
      record,
      10
    );
    observeMarAgentCompactEvent(
      {
        ...base,
        type: 'context.compact_failed',
        compactionId: 'b',
        cancelled: false,
        code: 'FAILED'
      },
      starts,
      record,
      20
    );
    expect(record).toHaveBeenNthCalledWith(1, 'compact', 'skip', 'cancelled', undefined);
    expect(record).toHaveBeenNthCalledWith(2, 'compact', 'failure', 'compact_failed', undefined);
  });
});

it('separates a lost conditional write from title failure without leaking recorder errors', () => {
  const record = vi.fn();
  startMarAgentTitleObservation(record)('condition_miss');
  expect(record).toHaveBeenCalledExactlyOnceWith(
    'title',
    'skip',
    'condition_miss',
    expect.any(Number)
  );
  const broken = startMarAgentTitleObservation(() => {
    throw new Error('broken diagnostics');
  });
  expect(() => broken('saved')).not.toThrow();
});
