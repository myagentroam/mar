import { describe, expect, it, vi } from 'vitest';
import { createExecutionCompaction } from '../../src/sdk/execution-compaction.js';
import { createExecutionCompactionFlight } from '../../src/sdk/execution-compaction-flight.js';
import { CompactCoordinator } from '../../src/runtime/compaction/coordinator.js';
import { CompactRollouts } from '../../src/runtime/compaction/rollouts.js';
import { SessionExecution, type ExecutionEventPayload } from '../../src/sdk/session-execution.js';
import type { SessionModelMessage } from '../../src/session/model-request.js';

const unused = (): never => {
  throw new Error('not used');
};
const worldState = (generation: string) => ({
  generation,
  initialized: true,
  instructionSnapshot: undefined,
  resourceSnapshot: undefined,
  entries: []
});
const environment = () => ({ platform: 'linux', workspace: '/tmp' });

describe('execution compaction', () => {
  it('does not announce a hard-watermark wait after starting READY publication', async () => {
    const messages: SessionModelMessage[] = [
      { role: 'user', content: 'old' },
      { role: 'assistant', content: 'answer' }
    ];
    const coordinator = new CompactCoordinator();
    const ready = Promise.withResolvers<void>();
    const publish = Promise.withResolvers<void>();
    const failure = new Error('installation failed');
    const events: ExecutionEventPayload[] = [];
    const emit = async (event: ExecutionEventPayload) => {
      events.push(event);
      if (event.type === 'context.compacting' && event.stage === 'READY') {
        ready.resolve();
        await publish.promise;
      }
    };
    const retainedResources = vi.fn(async () => {
      throw failure;
    });
    const leaf = createExecutionCompaction({
      mode: 'run',
      sessionId: 'session',
      executionId: 'execution',
      turnId: 'turn',
      model: { id: 'model', contextWindowTokens: 1000 },
      messages,
      pendingInputs: new Map(),
      messageSources: new WeakMap(),
      modelContext: {
        worldState: worldState('g'),
        replaceCompactMessages: unused,
        adoptCompactCheckpoint: unused
      },
      resourceInput: { checkpoint: unused },
      store: { compact: unused, append: unused },
      coordinator,
      rollouts: new CompactRollouts(messages, false),
      boundary: () => messages.length,
      updateBoundary: unused,
      snapshotTools: () => [],
      projectRequest: (history, tools) => ({ messages: history, tools }),
      usage: () => undefined,
      effort: () => 'low',
      environment,
      compose: async () => ({ text: 'system' }),
      generate: async () => ({ summary: 'summary' }),
      retainedResources,
      withProjection: (action) => action(),
      pendingDiscoveryNames: unused,
      recordCommit: unused,
      invalidateContext: unused,
      ensureCompactTailSource: unused,
      invalidateUsage: unused,
      emit
    });
    const { start, wait } = createExecutionCompactionFlight({
      coordinator,
      executionId: 'execution',
      manualId: undefined,
      mode: 'run',
      executionSignal: new AbortController().signal,
      compactSignal: new AbortController().signal,
      currentManual: () => false,
      preparedId: leaf.preparedId,
      compact: leaf.run,
      perform: (input, run) => run(input, { signal: new AbortController().signal }),
      emit
    });
    const flight = start({ async: true, manual: true });
    await ready.promise;
    const install = wait({ usePrepared: true });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(retainedResources).not.toHaveBeenCalled();
    } finally {
      publish.resolve();
      await expect(install).rejects.toBe(failure);
    }
    expect(events).toMatchObject([
      { type: 'context.compacting', compactionId: flight.id, stage: 'GENERATING', async: true },
      { type: 'context.compacting', compactionId: flight.id, stage: 'READY', async: true },
      { type: 'context.compact_failed', compactionId: flight.id, async: true }
    ]);
  });

  it('does not commit a generated candidate when the source generation changes', async () => {
    const messages: SessionModelMessage[] = [
      { role: 'user', content: 'old' },
      { role: 'assistant', content: 'answer' }
    ];
    const world = worldState('before');
    const contextual: SessionModelMessage = {
      role: 'user',
      contextKind: 'contextual',
      content: 'CAPTURED_CONTEXT'
    };
    const compact = vi.fn();
    const { run: leaf } = createExecutionCompaction({
      mode: 'compact',
      sessionId: 'session',
      executionId: 'execution',
      turnId: 'turn',
      model: { id: 'model', contextWindowTokens: 1000 },
      messages,
      pendingInputs: new Map(),
      messageSources: new WeakMap(),
      modelContext: {
        worldState: world,
        replaceCompactMessages: unused,
        adoptCompactCheckpoint: unused
      },
      resourceInput: { checkpoint: unused },
      store: { compact, append: unused },
      coordinator: new CompactCoordinator(),
      rollouts: new CompactRollouts(messages, false),
      boundary: () => messages.length,
      updateBoundary: () => {},
      snapshotTools: () => [],
      projectRequest: (history, tools) => ({ messages: [contextual, ...history], tools }),
      usage: () => undefined,
      effort: () => 'low',
      environment,
      compose: async () => {
        contextual.content = 'LATER_CONTEXT';
        return { text: 'system' };
      },
      generate: async (snapshot) => {
        expect(snapshot.requestMessages[0]!.content).toBe('CAPTURED_CONTEXT');
        expect(snapshot.history).toEqual(messages);
        world.generation = 'after';
        return { summary: 'summary' };
      },
      retainedResources: async () => undefined,
      withProjection: (action) => action(),
      recordCommit: () => {},
      invalidateContext: () => {},
      ensureCompactTailSource: unused,
      invalidateUsage: () => {},
      emit: async () => {}
    });
    await expect(
      leaf({}, new AbortController().signal, async () => {}, 'compact')
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_COMPACT_STALE'
    });
    expect(compact).not.toHaveBeenCalled();
  });

  it('preserves the committed receipt and poisons the execution if live projection fails', async () => {
    const messages: SessionModelMessage[] = [
      { role: 'user', content: 'old' },
      { role: 'assistant', content: 'answer' }
    ];
    const owner = new SessionExecution(
      's',
      'e',
      't',
      'run',
      'user',
      {
        modelId: 'model',
        mode: 'run',
        models: new Map(),
        generation: 0,
        instruction: undefined
      },
      new Set()
    );
    const failure = new Error('reset continuation');
    const committed: string[] = [];
    const coordinator = new CompactCoordinator();
    const { run: leaf } = createExecutionCompaction({
      mode: 'compact',
      sessionId: 's',
      executionId: 'e',
      turnId: 't',
      model: { id: 'model', contextWindowTokens: 1000 },
      messages,
      pendingInputs: new Map(),
      messageSources: new WeakMap(),
      modelContext: {
        worldState: worldState('g'),
        replaceCompactMessages: () => {
          throw failure;
        },
        adoptCompactCheckpoint: unused
      },
      resourceInput: { checkpoint: () => ({ version: 1 }) },
      store: {
        append: unused,
        compact: async () => ({
          recordId: 'checkpoint',
          sessionId: 's',
          sequence: 1,
          timestamp: 'now',
          type: 'compact.completed',
          payload: {}
        })
      },
      coordinator,
      rollouts: new CompactRollouts(messages, false),
      boundary: () => messages.length,
      updateBoundary: () => {},
      snapshotTools: () => [],
      projectRequest: (history, tools) => ({ messages: history, tools }),
      usage: () => undefined,
      effort: () => 'low',
      environment,
      compose: async () => ({ text: 'system' }),
      generate: async () => ({ summary: 'summary' }),
      retainedResources: async () => undefined,
      withProjection: (action) => action(),
      recordCommit: (id) => committed.push(id),
      invalidateContext: (error) => owner.invalidateContext(error),
      ensureCompactTailSource: unused,
      invalidateUsage: () => {},
      emit: async () => {}
    });
    coordinator.start('compact', undefined, (prepare, signal) =>
      leaf({}, signal, prepare, 'compact')
    );
    await expect(coordinator.checkpoint(true).catch(() => owner.assertContextValid())).rejects.toBe(
      failure
    );
    expect(committed).toEqual(['checkpoint']);
    expect(() => owner.assertContextValid()).toThrow(failure);
  });
});
