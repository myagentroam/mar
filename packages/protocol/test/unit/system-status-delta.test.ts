import { nodeCapabilitiesSchema } from '../../src/index.js';
import { describe, expect, it } from 'vitest';
import { systemStatusDeltaSchema } from '../../src/system-status-delta.js';

const valid = {
  sequence: 1,
  gap: false,
  metrics: {
    compact: {
      success: 2,
      failure: 1,
      skip: 1,
      reasons: { compact_failed: 1, cancelled: 1 },
      duration: { count: 3, totalMs: 120, maxMs: 80 }
    },
    title: {
      success: 1,
      failure: 1,
      skip: 2,
      reasons: { persistence: 1, condition_miss: 2 },
      duration: { count: 2, totalMs: 40, maxMs: 25 }
    }
  }
};

describe('systemStatusDeltaSchema', () => {
  it('accepts bounded fixed Node metrics and strips unknown fields', () => {
    const parsed = systemStatusDeltaSchema.parse({ ...valid, future: true });
    expect(parsed).toEqual(valid);
  });

  it.each([
    { ...valid, sequence: 0 },
    { ...valid, sequence: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, metrics: { ...valid.metrics, compact: { ...valid.metrics.compact, success: -1 } } },
    {
      ...valid,
      metrics: {
        ...valid.metrics,
        title: {
          ...valid.metrics.title,
          reasons: { ...valid.metrics.title.reasons, generation: -1 }
        }
      }
    },
    {
      ...valid,
      metrics: {
        ...valid.metrics,
        compact: { ...valid.metrics.compact, success: 1_000_001 }
      }
    },
    {
      ...valid,
      metrics: {
        ...valid.metrics,
        compact: { ...valid.metrics.compact, duration: { count: 1, totalMs: 5, maxMs: 6 } }
      }
    }
  ])('rejects malformed known values %#', (input) => {
    expect(systemStatusDeltaSchema.safeParse(input).success).toBe(false);
  });

  it('strips unknown reason buckets and duration extensions', () => {
    const input = {
      ...valid,
      metrics: {
        ...valid.metrics,
        compact: {
          ...valid.metrics.compact,
          reasons: { ...valid.metrics.compact.reasons, future: 2 },
          duration: { ...valid.metrics.compact.duration, future: 10 }
        }
      }
    };
    const parsed = systemStatusDeltaSchema.parse(input);
    expect(parsed.metrics.compact.reasons).not.toHaveProperty('future');
    expect(parsed.metrics.compact.duration).not.toHaveProperty('future');
  });
});

it('treats the status capability as an optional, versioned extension', () => {
  const base = {
    platform: 'linux',
    architecture: 'x64',
    nodeVersion: 'v24',
    nodeAppVersion: '0.16.69',
    codex: { available: false },
    claudeCode: { available: false }
  };
  expect(nodeCapabilitiesSchema.parse(base)).not.toHaveProperty('systemStatus');
  expect(
    nodeCapabilitiesSchema.parse({ ...base, systemStatus: { apiVersion: 1, future: true } })
      .systemStatus
  ).toEqual({ apiVersion: 1 });
  expect(
    nodeCapabilitiesSchema.safeParse({ ...base, systemStatus: { apiVersion: '1' } }).success
  ).toBe(false);
});
