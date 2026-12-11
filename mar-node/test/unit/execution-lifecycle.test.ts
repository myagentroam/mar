import { describe, expect, it, vi } from 'vitest';
import { ExecutionLifecycle } from '../../src/application/execution-lifecycle.js';

describe('execution lifecycle', () => {
  it('suppresses queued dispatch during upgrade and otherwise respects the delay', async () => {
    let pending = true;
    const continuous = { schedule: vi.fn(), dispatch: vi.fn(async () => {}) };
    const owner = new ExecutionLifecycle(
      continuous as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { pending: () => pending } as never
    );
    await owner.dispatchQueue('session');
    expect(continuous.dispatch).not.toHaveBeenCalled();
    pending = false;
    await owner.dispatchQueue('session', 10);
    expect(continuous.schedule).toHaveBeenCalledWith('session', 10);
    await owner.dispatchQueue('session');
    expect(continuous.dispatch).toHaveBeenCalledWith('session');
  });

  it('keeps terminal, progress and release ordering across owners', () => {
    const calls: string[] = [];
    const continuous = {
      runTerminated: vi.fn(() => calls.push('terminal')),
      remove: vi.fn(() => calls.push('remove'))
    };
    const goal = {
      releaseExecution: vi.fn(() => calls.push('goal-release')),
      executionProgress: vi.fn(() => calls.push('progress'))
    };
    const usage = { release: vi.fn(() => calls.push('usage')) };
    const runtime = {
      revokeExecutionMcps: vi.fn(() => calls.push('revoke-mcps')),
      getAgentSession: vi.fn()
    };
    const events = { emitConversationItem: vi.fn(() => calls.push('event')) };
    const owner = new ExecutionLifecycle(
      continuous as never,
      goal as never,
      usage as never,
      runtime,
      events as never,
      { pending: () => false } as never
    );
    owner.terminal({ sessionId: 'session', source: 'SCHEDULED' } as never);
    owner.emitItem('run', {});
    owner.release('run');
    expect(calls).toEqual([
      'terminal',
      'progress',
      'event',
      'usage',
      'goal-release',
      'revoke-mcps',
      'remove'
    ]);
    expect(runtime.revokeExecutionMcps).toHaveBeenCalledWith('run');
  });
});
