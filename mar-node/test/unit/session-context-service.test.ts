import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionContextService } from '../../src/session/session-context-service.js';
import type { NodeAgentSession } from '../../src/session/contracts.js';
import type { RunnerRegistry } from '../../src/runner/runner-registry.js';
import type { RunnerContextUsage } from '../../src/runner/contracts.js';

afterEach(() => vi.useRealTimers());

const session = {
  id: 'session',
  workspaceId: 'workspace',
  runner: 'mar-agent',
  externalSessionId: 'native',
  modelId: 'model'
} as NodeAgentSession;

function fixture(readContextUsage: () => Promise<RunnerContextUsage | undefined>) {
  const publish = vi.fn();
  const service = new SessionContextService({
    runners: { product: () => ({ readContextUsage }) } as unknown as RunnerRegistry,
    session: () => session,
    stopped: () => false,
    publish
  });
  return { service, publish };
}

describe('Session context GC count', () => {
  it('republishes an unchanged snapshot once after Compact, even when an ordinary refresh supersedes it', async () => {
    vi.useFakeTimers();
    const { service, publish } = fixture(async () => ({
      usedTokens: 500,
      maxTokens: 1000,
      gcCount: 0,
      gcReclaimedTokens: 0
    }));
    try {
      const { context } = await service.read(session);
      service.schedule(session.id, { republish: true });
      expect(service.snapshot(session.id)).toBeNull();
      service.schedule(session.id);
      await vi.advanceTimersByTimeAsync(100);
      expect(publish).toHaveBeenCalledExactlyOnceWith({
        sessionId: session.id,
        workspaceId: session.workspaceId,
        context,
        pending: false
      });
      await vi.advanceTimersByTimeAsync(1400);
      service.schedule(session.id);
      await vi.advanceTimersByTimeAsync(1500);
      expect(publish).toHaveBeenCalledTimes(1);
    } finally {
      service.dispose();
    }
  });

  it.each(['missing', 'rejected'] as const)(
    'republishes the next usable snapshot after the Compact refresh reads are %s',
    async (unavailable) => {
      vi.useFakeTimers();
      const usage = { usedTokens: 500, maxTokens: 1000 };
      const read = vi.fn<() => Promise<RunnerContextUsage | undefined>>().mockResolvedValue(usage);
      const { service, publish } = fixture(read);
      try {
        const { context } = await service.read(session);
        service.schedule(session, { republish: true });
        if (unavailable === 'missing') read.mockResolvedValue(undefined);
        else read.mockRejectedValue(new Error('Usage not yet readable.'));
        await vi.advanceTimersByTimeAsync(1500);
        expect(read).toHaveBeenCalledTimes(4);

        read.mockResolvedValue(usage);
        // An explicit read can refill the cache before the next Watch refresh.
        await service.read(session);
        publish.mockClear();
        service.schedule(session);
        await vi.advanceTimersByTimeAsync(1500);
        expect(publish).toHaveBeenCalledExactlyOnceWith({
          sessionId: session.id,
          workspaceId: session.workspaceId,
          context,
          pending: false
        });
      } finally {
        service.dispose();
      }
    }
  );

  it.each(['refresh', 'explicit read'] as const)(
    'does not let an older %s overwrite the installed Compact snapshot',
    async (source) => {
      vi.useFakeTimers();
      const old = Promise.withResolvers<RunnerContextUsage>();
      const read = vi.fn<() => Promise<RunnerContextUsage>>().mockResolvedValue({
        usedTokens: 100,
        maxTokens: 1000
      });
      read.mockReturnValueOnce(old.promise);
      const { service, publish } = fixture(read);
      try {
        const pending = source === 'explicit read' ? service.read(session) : undefined;
        if (source === 'refresh') service.schedule(session);
        await vi.advanceTimersByTimeAsync(100);
        expect(read).toHaveBeenCalledTimes(1);
        service.schedule(session, { republish: true });
        await vi.advanceTimersByTimeAsync(1500);
        expect(service.snapshot(session.id)?.usedTokens).toBe(100);

        old.resolve({ usedTokens: 500, maxTokens: 1000 });
        await pending;
        await vi.advanceTimersByTimeAsync(0);
        expect(service.snapshot(session.id)?.usedTokens).toBe(100);
        expect(publish).toHaveBeenCalledTimes(1);
      } finally {
        service.dispose();
      }
    }
  );

  it('publishes count-only and token-only changes and retains them in the authoritative snapshot', async () => {
    vi.useFakeTimers();
    let usage: RunnerContextUsage = {
      usedTokens: 500,
      maxTokens: 1000,
      gcCount: 0,
      gcReclaimedTokens: 0
    };
    const { service, publish } = fixture(async () => usage);
    try {
      expect((await service.read(session)).context).toEqual({
        model: 'model',
        usedTokens: 500,
        maxTokens: 1000,
        percentage: 50,
        gcCount: 0,
        gcReclaimedTokens: 0
      });
      usage = { ...usage, gcCount: 1 };
      service.schedule(session);
      await vi.advanceTimersByTimeAsync(100);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls[0]?.[0].context.gcCount).toBe(1);
      expect(service.snapshot(session.id)?.gcCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1400);
      expect(publish).toHaveBeenCalledTimes(1);
      usage = { ...usage, gcReclaimedTokens: 12345 };
      service.schedule(session);
      await vi.advanceTimersByTimeAsync(100);
      expect(publish).toHaveBeenCalledTimes(2);
      expect(publish.mock.calls[1]?.[0].context.gcReclaimedTokens).toBe(12345);
      expect(service.snapshot(session.id)?.gcReclaimedTokens).toBe(12345);
      await vi.advanceTimersByTimeAsync(1400);
      expect(publish).toHaveBeenCalledTimes(2);
      usage = { usedTokens: 500, maxTokens: 1000 };
      service.schedule(session);
      await vi.advanceTimersByTimeAsync(100);
      expect(publish).toHaveBeenCalledTimes(3);
      expect(publish.mock.calls[2]?.[0].context).not.toHaveProperty('gcCount');
      expect(publish.mock.calls[2]?.[0].context).not.toHaveProperty('gcReclaimedTokens');
    } finally {
      service.dispose();
    }
  });
});
