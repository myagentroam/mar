import { randomUUID } from 'node:crypto';
import { describeAgentError } from '../error.js';
import type { ExtensionCompactInput } from '../extensions/session-input.js';
import type { CompactCoordinator } from '../runtime/compaction/coordinator.js';
import type { ExecutionEventPayload } from './session-execution.js';

export type ExecutionCompactInput = ExtensionCompactInput & {
  readonly speculative?: boolean;
  readonly usePrepared?: boolean;
  readonly manual?: boolean;
  readonly overflowRecovery?: boolean;
};
type CompactInput = ExecutionCompactInput;

/** Owns Compact flight admission, joining, cancellation and failure publication. */
export function createExecutionCompactionFlight(ports: {
  readonly coordinator: CompactCoordinator;
  readonly executionId: string;
  readonly manualId: string | undefined;
  readonly mode: 'run' | 'plan' | 'compact';
  readonly executionSignal: AbortSignal;
  readonly compactSignal: AbortSignal;
  preparedId?(): string | undefined;
  currentManual(): boolean;
  compact(
    input: CompactInput,
    signal: AbortSignal,
    prepare: () => Promise<void>,
    id: string
  ): Promise<boolean>;
  perform(
    input: ExtensionCompactInput,
    run: (
      effective: ExtensionCompactInput,
      call: { signal: AbortSignal }
    ) => Promise<{ changed: boolean; executionId: string }>
  ): Promise<{ changed: boolean }>;
  emit(event: ExecutionEventPayload): Promise<void>;
}) {
  // A flight started in the background becomes blocking only when we announce a wait for it.
  let blockingFlightId: string | undefined;
  const start = (input: CompactInput = {}, waitedForCandidateId?: string) => {
    const preparedId = input.usePrepared ? ports.preparedId?.() : undefined;
    const id = preparedId ?? ports.manualId ?? randomUUID();
    const flight = ports.coordinator.start(
      id,
      input.focus,
      async (prepare, signal) => {
        const linked = AbortSignal.any([signal, ports.executionSignal, ports.compactSignal]);
        try {
          if (ports.mode === 'compact' && ports.currentManual())
            return await ports.compact(input, linked, prepare, id);
          // Extensions can rewrite the focus; the flight alone owns scheduling and adoption.
          const { focus, async, ...policy } = input;
          const request: ExtensionCompactInput = {
            ...(focus === undefined ? {} : { focus }),
            ...(async === undefined ? {} : { async })
          };
          return (
            await ports.perform(request, async (effective, call) => ({
              changed: await ports.compact(
                {
                  ...policy,
                  ...(effective.focus === undefined ? {} : { focus: effective.focus }),
                  async: async === true
                },
                AbortSignal.any([linked, call.signal]),
                prepare,
                id
              ),
              executionId: ports.executionId
            }))
          ).changed;
        } catch (error) {
          const diagnostic = describeAgentError(error, 'MAR_AGENT_COMPACT_FAILED');
          try {
            await ports.emit({
              type: 'context.compact_failed',
              compactionId: id,
              code: diagnostic.code,
              // A prepared candidate can install without waiting, even at a blocking checkpoint.
              async:
                (input.async === true || preparedId !== undefined) &&
                waitedForCandidateId !== id &&
                blockingFlightId !== id,
              cancelled: linked.aborted
            });
          } catch {
            // Failure notification cannot replace the authoritative Compact error.
          }
          throw error;
        }
      },
      input.speculative
    );
    return flight;
  };
  const wait = async (input: CompactInput = {}) => {
    let waitedForCandidateId: string | undefined;
    if (input.usePrepared && ports.coordinator.speculative) {
      const speculativeId =
        ports.preparedId?.() === undefined ? ports.coordinator.unfinishedSpeculationId : undefined;
      if (speculativeId === undefined) await ports.coordinator.checkpoint(true);
      else {
        // Mark the flight as blocking before publication can yield to its READY path.
        waitedForCandidateId = speculativeId;
        blockingFlightId = speculativeId;
        await Promise.all([
          ports.coordinator.checkpoint(true).finally(() => {
            blockingFlightId = undefined;
          }),
          ports.emit({
            type: 'context.compacting',
            compactionId: speculativeId,
            stage: 'WAITING',
            async: false
          })
        ]);
      }
    }
    const candidateId =
      input.usePrepared || input.manual || ports.mode === 'compact'
        ? ports.preparedId?.()
        : undefined;
    if (input.usePrepared && candidateId === undefined && !ports.coordinator.pending) return false;
    const flight = start(input, waitedForCandidateId);
    if (input.async) return false;
    // Automatic adoption keeps the candidate ID. If we joined a different flight, only
    // that flight's checkpoint readiness can tell us whether generation is still pending.
    const adoptingPrepared =
      candidateId !== undefined && (!input.usePrepared || candidateId === flight.id);
    const waits = !adoptingPrepared && !ports.coordinator.checkpointReady;
    if (waits) blockingFlightId = flight.id;
    try {
      if (waits)
        await ports.emit({
          type: 'context.compacting',
          compactionId: flight.id,
          stage: 'WAITING',
          async: false
        });
      return (await ports.coordinator.checkpoint(true)) ?? false;
    } finally {
      if (waits) blockingFlightId = undefined;
    }
  };
  return { start, wait };
}
