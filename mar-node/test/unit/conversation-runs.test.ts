import { describe, expect, it, vi } from 'vitest';
import type { ConversationRuntimeHandle } from '../../src/hosting/runtime-contracts.js';
import { ConversationRuns } from '../../src/hosting/conversation-runs.js';

function handle(id: string): ConversationRuntimeHandle {
  return {
    run: { id, status: 'RUNNING', startedAt: 1, completedAt: null },
    completion: Promise.resolve({ status: 'SUCCEEDED', completedAt: 2 }),
    cancel: vi.fn(() => true)
  };
}

describe('Hosted Conversation Run ownership', () => {
  it('registers a message admission synchronously and reuses it for the same request', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = { findMessage: vi.fn(() => undefined) };
    const runs = new ConversationRuns({
      onHistoryPruned: vi.fn(),
      isDeleting: () => false,
      store: store as never,
      conversationWatch: {} as never,
      now: Date.now,
      nodeId: () => 'node',
      publishWorkbenchEvent: () => undefined,
      uploads: {} as never,
      runtime: {} as never,
      templates: {} as never,
      modelUsage: undefined
    });
    const begin = vi.fn(() => gate);
    const first = runs.admitMessage(
      1,
      'conversation',
      'message',
      undefined,
      false,
      'message',
      begin
    );
    expect(
      runs.admitMessage(1, 'conversation', 'message', undefined, false, 'message', begin)
    ).toBe(first);
    await expect(
      runs.admitMessage(1, 'conversation', 'other', undefined, true, 'other', begin)
    ).rejects.toThrow('CONVERSATION_RUN_ACTIVE');
    expect(begin).toHaveBeenCalledOnce();
    release();
    await first;
    await runs.waitForAdmissions('conversation');
  });
  it('does not release a replacement when an older settlement completes', () => {
    const runs = new ConversationRuns({
      onHistoryPruned: vi.fn(),
      isDeleting: () => false,
      store: {} as never,
      conversationWatch: {} as never,
      now: Date.now,
      nodeId: () => 'node',
      publishWorkbenchEvent: () => undefined,
      uploads: {} as never,
      runtime: {} as never,
      templates: {} as never,
      modelUsage: undefined
    });
    const old = handle('old');
    const next = handle('next');
    const oldSettlement = Promise.resolve();
    const nextSettlement = Promise.resolve();
    runs.accept({ id: 'conversation', modelId: 'model' }, old);
    runs.trackSettlement('conversation', oldSettlement);
    runs.accept({ id: 'conversation', modelId: 'model' }, next);
    runs.trackSettlement('conversation', nextSettlement);
    runs.release('conversation', old, oldSettlement);
    expect(runs.current('conversation')).toBe(next);
    expect(runs.settlement('conversation')).toBe(nextSettlement);
    runs.release('conversation', next, nextSettlement);
    expect(runs.busy('conversation')).toBe(false);
  });

  it.each([false, true])(
    'joins pending admissions and preserves cancellation intent by Run (already stopping: %s)',
    async (alreadyStopping) => {
      const runs = new ConversationRuns({
        onHistoryPruned: vi.fn(),
        isDeleting: () => false,
        store: {} as never,
        conversationWatch: {} as never,
        now: Date.now,
        nodeId: () => 'node',
        publishWorkbenchEvent: () => undefined,
        uploads: {} as never,
        runtime: {} as never,
        templates: {} as never,
        modelUsage: undefined
      });
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      runs.acceptMessage('conversation', 'message', pending);
      const active = alreadyStopping
        ? { ...handle('run'), cancel: vi.fn(() => false) }
        : handle('run');
      runs.accept({ id: 'conversation', modelId: 'model' }, active);
      if (alreadyStopping) runs.markInterruption('conversation', active.run.id);
      const closing = runs.close();
      expect(active.cancel).toHaveBeenCalledOnce();
      expect(active.cancel).toHaveBeenCalledWith('shutdown');
      expect(runs.expectsInterruption('conversation', 'run')).toBe(true);
      let joined = false;
      const wait = runs.waitForAdmissions('conversation').then(() => {
        joined = true;
      });
      await Promise.resolve();
      expect(joined).toBe(false);
      release();
      await wait;
      await closing;
      expect(joined).toBe(true);
      expect(runs.hasPending('conversation')).toBe(false);
    }
  );
});
