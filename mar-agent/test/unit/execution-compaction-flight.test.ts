import { describe, expect, it } from 'vitest';
import { CompactCoordinator } from '../../src/runtime/compaction/coordinator.js';
import { createExecutionCompactionFlight } from '../../src/sdk/execution-compaction-flight.js';

describe('execution compaction flights', () => {
  it.each(['compact', 'run'] as const)(
    'preserves the %s Compact error when its failure notification also fails',
    async (mode) => {
      const coordinator = new CompactCoordinator();
      const primary = new Error('compact failed');
      const secondary = new Error('failure publication failed');
      const emitted: string[] = [];
      const flight = createExecutionCompactionFlight({
        coordinator,
        executionId: 'execution',
        manualId: undefined,
        mode,
        executionSignal: new AbortController().signal,
        compactSignal: new AbortController().signal,
        currentManual: () => mode === 'compact',
        compact: async () => {
          throw primary;
        },
        perform: (input, run) => run(input, { signal: new AbortController().signal }),
        emit: async (event) => {
          emitted.push(event.type);
          throw secondary;
        }
      });
      flight.start({ async: mode === 'run' });
      await expect(coordinator.checkpoint(true)).rejects.toBe(primary);
      expect(emitted).toEqual(['context.compact_failed']);
      expect(coordinator.pending).toBe(false);
    }
  );

  it('still exposes a failure to publish the normal waiting event', async () => {
    const coordinator = new CompactCoordinator();
    const failure = new Error('waiting publication failed');
    const flight = createExecutionCompactionFlight({
      coordinator,
      executionId: 'execution',
      manualId: undefined,
      mode: 'run',
      executionSignal: new AbortController().signal,
      compactSignal: new AbortController().signal,
      currentManual: () => false,
      compact: async () => true,
      perform: (input, run) => run(input, { signal: new AbortController().signal }),
      emit: async () => {
        throw failure;
      }
    });
    await expect(flight.wait()).rejects.toBe(failure);
    await coordinator.checkpoint(true);
  });

  it('joins an existing flight and publishes one waiting event', async () => {
    const coordinator = new CompactCoordinator();
    let finish!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const events: string[] = [];
    let calls = 0;
    const flight = createExecutionCompactionFlight({
      coordinator,
      executionId: 'execution',
      manualId: undefined,
      mode: 'run',
      executionSignal: new AbortController().signal,
      compactSignal: new AbortController().signal,
      currentManual: () => false,
      perform: (input, run) => run(input, { signal: new AbortController().signal }),
      compact: async (_input, _signal, prepare) => {
        calls++;
        entered();
        await gate;
        await prepare();
        return true;
      },
      emit: async (event) => {
        events.push(event.type);
      }
    });
    const first = flight.start({ async: true });
    await started;
    const joined = flight.wait();
    finish();
    await expect(joined).resolves.toBe(true);
    await expect(first.result).resolves.toBe(true);
    expect(calls).toBe(1);
    expect(events).toEqual(['context.compacting']);
  });

  it('lets middleware remove focus without exposing or changing scheduling policy', async () => {
    const coordinator = new CompactCoordinator();
    const observed: unknown[] = [];
    const flight = createExecutionCompactionFlight({
      coordinator,
      executionId: 'execution',
      manualId: undefined,
      mode: 'run',
      executionSignal: new AbortController().signal,
      compactSignal: new AbortController().signal,
      currentManual: () => false,
      perform: (input, run) => {
        observed.push(input);
        const effective = { async: false, speculative: false, usePrepared: true };
        return run(effective, { signal: new AbortController().signal });
      },
      compact: async (input) => {
        observed.push(input);
        return false;
      },
      emit: async () => {}
    });
    await flight.start({ focus: 'Original focus', async: true, speculative: true }).result;
    expect(observed).toEqual([
      { focus: 'Original focus', async: true },
      { async: true, speculative: true }
    ]);
  });

  it.each([
    ['generating', 'success'],
    ['persisted', 'success'],
    ['settled', 'success'],
    ['generating', 'failure'],
    ['persisted', 'failure'],
    ['settled', 'cancelled']
  ] as const)(
    'reports speculation that is %s at the hard gate with %s on installation',
    async (stage, outcome) => {
      const coordinator = new CompactCoordinator();
      const compact = new AbortController();
      const failure = new Error('installation rejected');
      const generation = Promise.withResolvers<void>();
      const persisted = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const waitingPublication = Promise.withResolvers<void>();
      const events: string[] = [];
      let preparedId: string | undefined;
      const flight = createExecutionCompactionFlight({
        coordinator,
        executionId: 'execution',
        manualId: undefined,
        mode: 'run',
        executionSignal: new AbortController().signal,
        compactSignal: compact.signal,
        currentManual: () => false,
        preparedId: () => preparedId,
        perform: (input, run) => run(input, { signal: new AbortController().signal }),
        compact: async (input, _signal, prepare, id) => {
          if (input.speculative) {
            await generation.promise;
            preparedId = id;
            if (!coordinator.waiting) events.push('READY');
            persisted.resolve();
            await finish.promise;
            return false;
          }
          await prepare();
          expect(id).toBe(preparedId);
          if (outcome === 'cancelled') compact.abort(failure);
          if (outcome !== 'success') throw failure;
          events.push('INSTALLED');
          return true;
        },
        emit: async (event) => {
          if (event.type === 'context.compact_failed') {
            expect(event.compactionId).toBe(preparedId);
            events.push(
              `${event.async ? 'DIRECT' : 'BLOCKING'}_${event.cancelled ? 'CANCELLED' : 'FAILED'}`
            );
          }
          if (event.type !== 'context.compacting' || event.stage !== 'WAITING') return;
          events.push(event.stage);
          await waitingPublication.promise;
        }
      });
      const background = flight.start({ async: true, speculative: true });
      if (stage !== 'generating') {
        generation.resolve();
        await persisted.promise;
      }
      if (stage === 'settled') {
        finish.resolve();
        await background.result;
      }
      const installation = flight.wait({ usePrepared: true });
      generation.resolve();
      finish.resolve();
      await background.result;
      expect(events).not.toContain('INSTALLED');
      waitingPublication.resolve();
      if (outcome === 'success') await expect(installation).resolves.toBe(true);
      else await expect(installation).rejects.toBe(failure);
      const blocked = stage === 'generating';
      expect(events).toEqual([
        blocked ? 'WAITING' : 'READY',
        outcome === 'success'
          ? 'INSTALLED'
          : `${blocked ? 'BLOCKING' : 'DIRECT'}_${outcome === 'cancelled' ? 'CANCELLED' : 'FAILED'}`
      ]);
    }
  );
});
