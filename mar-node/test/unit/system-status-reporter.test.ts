import { describe, expect, it, vi } from 'vitest';
import { SystemStatusReporter } from '../../src/service/system-status-reporter.js';

describe('SystemStatusReporter', () => {
  it('bounds terminal aggregates, rate-limits, and marks a dropped frame as a gap', () => {
    const reporter = new SystemStatusReporter();
    reporter.setEnabled(true);
    reporter.record('compact', 'success', undefined, 12);
    reporter.record('title', 'skip', 'cancelled', 45);
    const send = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);

    expect(reporter.flush(send, 100_000)).toBe(false);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        sequence: 1,
        gap: false,
        metrics: expect.objectContaining({ compact: expect.anything() })
      })
    );
    expect(send.mock.calls[0]?.[0].metrics.title).not.toHaveProperty('duration');
    reporter.record('title', 'failure', 'generation', 30);
    expect(reporter.flush(send, 159_999)).toBe(false);
    expect(reporter.flush(send, 160_000)).toBe(true);
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sequence: 2,
        gap: true,
        metrics: expect.objectContaining({ title: expect.anything() })
      })
    );
  });

  it('drops pending data when capability is not confirmed and restarts sequence per connection', () => {
    const reporter = new SystemStatusReporter();
    reporter.record('title', 'skip', 'cancelled');
    reporter.setEnabled(false);
    reporter.setEnabled(true);
    const send = vi.fn().mockReturnValue(true);
    expect(reporter.flush(send, 100_000)).toBe(false);
    reporter.record('compact', 'failure', 'compact_failed');
    expect(reporter.flush(send, 160_000)).toBe(true);
    reporter.resetConnection();
    reporter.setEnabled(true);
    reporter.record('compact', 'success');
    expect(reporter.flush(send, 219_999)).toBe(false);
    expect(reporter.flush(send, 220_000)).toBe(true);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ sequence: 1, gap: true }));
  });

  it('contains synchronous transport errors and marks the next report as incomplete', () => {
    const reporter = new SystemStatusReporter();
    reporter.setEnabled(true);
    reporter.record('title', 'success');
    expect(
      reporter.flush(() => {
        throw new Error('socket closed');
      }, 100_000)
    ).toBe(false);
    const send = vi.fn().mockReturnValue(true);
    reporter.record('title', 'failure', 'generation');
    expect(reporter.flush(send, 160_000)).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ sequence: 2, gap: true }));
  });
});
