import { describe, expect, it, vi } from 'vitest';
import { createExecutionCompaction } from '../../src/sdk/execution-compaction.js';
import { createExecutionCompactionFlight } from '../../src/sdk/execution-compaction-flight.js';
import { CompactCoordinator } from '../../src/runtime/compaction/coordinator.js';
import { CompactRollouts } from '../../src/runtime/compaction/rollouts.js';
import { SessionExecution, type ExecutionEventPayload } from '../../src/sdk/session-execution.js';
import type { SessionModelMessage } from '../../src/session/model-request.js';
import { ResourceInputProjection } from '../../src/sdk/resource-input.js';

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
const emptyHistory = { base: undefined };
const resourceInput = () =>
  new ResourceInputProjection(false, { readResource: unused }, 'session', []);

describe('execution compaction', () => {
  it.each([
    ['READY', 'prepared'],
    ['WAITING', 'generating'],
    ['WAITING', 'composing']
  ] as const)('preserves the Compact phase while publishing %s (%s)', async (stage, progress) => {
    const messages: SessionModelMessage[] = [
      { role: 'user', content: 'old' },
      { role: 'assistant', content: 'answer' },
      { role: 'tool', callId: 'snapshot-tool', content: 'tool result' }
    ];
    const coordinator = new CompactCoordinator();
    const publishing = Promise.withResolvers<void>();
    const publish = Promise.withResolvers<void>();
    const composing = Promise.withResolvers<void>();
    const compose = Promise.withResolvers<void>();
    const generating = Promise.withResolvers<void>();
    const generate = Promise.withResolvers<void>();
    const failure = new Error('installation failed');
    const events: ExecutionEventPayload[] = [];
    const emit = async (event: ExecutionEventPayload) => {
      events.push(event);
      if (event.type === 'context.compacting' && event.stage === stage) {
        publishing.resolve();
        await publish.promise;
      }
    };
    const retainedResources = vi.fn(async () => {
      throw failure;
    });
    const leaf = createExecutionCompaction({
      mode: 'run',
      history: emptyHistory,
      sessionId: 'session',
      executionId: 'execution',
      turnId: 'turn',
      model: { id: 'model', contextWindowTokens: 1000, inputCapabilities: ['TEXT'] },
      messages,
      pendingInputs: new Map(),
      messageSources: new WeakMap(),
      modelContext: {
        modelWork: () => ({}),
        worldState: worldState('g'),
        replaceCompactMessages: unused,
        adoptCompactCheckpoint: unused
      },
      resourceInput: resourceInput(),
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
      compose: async () => {
        composing.resolve();
        if (progress === 'composing') await compose.promise;
        return { text: 'system' };
      },
      generate: async () => {
        generating.resolve();
        if (stage === 'WAITING') await generate.promise;
        return { summary: 'summary' };
      },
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
    await (progress === 'prepared'
      ? publishing.promise
      : progress === 'generating'
        ? generating.promise
        : composing.promise);
    const install = wait({ usePrepared: true });
    try {
      await publishing.promise;
      compose.resolve();
      generate.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(retainedResources).not.toHaveBeenCalled();
    } finally {
      compose.resolve();
      generate.resolve();
      publish.resolve();
      await expect(install).rejects.toBe(failure);
    }
    const phase = (stage: 'GENERATING' | 'READY' | 'WAITING', async: boolean) => ({
      type: 'context.compacting',
      compactionId: flight.id,
      stage,
      async
    });
    expect(events).toMatchObject([
      ...(progress === 'composing' ? [] : [phase('GENERATING', true)]),
      phase(stage, stage === 'READY'),
      ...(progress === 'composing'
        ? [{ ...phase('WAITING', false), anchor: { kind: 'tool', id: 'snapshot-tool' } }]
        : []),
      { type: 'context.compact_failed', compactionId: flight.id, async: stage === 'READY' }
    ]);
  });

  it.each([false, true])(
    'does not commit a stale candidate or summarize pending handoff (switch=%s)',
    async (switching) => {
      const messages: SessionModelMessage[] = [
        { role: 'user', content: 'old' },
        { role: 'assistant', content: 'answer' }
      ];
      const prior = [...messages];
      if (switching)
        messages.push(
          { role: 'user', contextKind: 'contextual', content: 'handoff', modelSwitch: 'execution' },
          { role: 'user', content: 'unprocessed' }
        );
      const world = worldState('before');
      const contextual: SessionModelMessage = {
        role: 'user',
        contextKind: 'contextual',
        content: 'CAPTURED_CONTEXT'
      };
      const compact = vi.fn();
      const { run: leaf } = createExecutionCompaction({
        mode: switching ? 'run' : 'compact',
        history: emptyHistory,
        sessionId: 'session',
        executionId: 'execution',
        turnId: 'turn',
        model: { id: 'model', contextWindowTokens: 1000, inputCapabilities: ['TEXT', 'IMAGE'] },
        messages,
        pendingInputs: new Map(),
        messageSources: new WeakMap(),
        modelContext: {
          modelWork: () => (switching ? { pendingModelSwitch: true } : {}),
          worldState: world,
          replaceCompactMessages: unused,
          adoptCompactCheckpoint: unused
        },
        resourceInput: resourceInput(),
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
          expect(snapshot.nativeRequest.messages[0]!.content).toBe('CAPTURED_CONTEXT');
          expect(snapshot.history).toEqual(prior);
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
    }
  );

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
      history: emptyHistory,
      sessionId: 's',
      executionId: 'e',
      turnId: 't',
      model: { id: 'model', contextWindowTokens: 1000, inputCapabilities: ['TEXT'] },
      messages,
      pendingInputs: new Map(),
      messageSources: new WeakMap(),
      modelContext: {
        modelWork: () => ({}),
        worldState: worldState('g'),
        replaceCompactMessages: () => {
          throw failure;
        },
        adoptCompactCheckpoint: unused
      },
      resourceInput: resourceInput(),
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
