import { splitContextualPrompt } from '../runtime/context/contextual-blocks.js';
import { AgentError } from '../error.js';
import {
  selectRecentDialogue,
  type RecentDialogueLimits
} from '../runtime/compaction/recent-dialogue.js';
import { compactSnapshotAnchor } from '../runtime/compaction/retained-context.js';
import { DEFAULT_COMPACTION_FOCUS } from '../runtime/compaction/history.js';
import type { SessionModelMessage, SessionModelRequest } from '../session/model-request.js';
import type { SessionRecord } from '../session/record-contract.js';
import type { SessionStore } from '../session/store/contracts.js';
import type { AgentModelConfiguration } from '../model/configuration.js';
import type { ClientToolDefinition } from '../tools/contracts.js';
import type { EnvironmentContextState } from '../prompts/core.js';
import type { CompactCoordinator } from '../runtime/compaction/coordinator.js';
import type { ExecutionEventPayload } from './session-execution.js';
import type { ResourceInputProjection } from './resource-input.js';
import type { createExecutionModelContext } from './execution-model-context.js';
import type { generateExecutionCompaction } from './execution-compact-generation.js';
import { commitExecutionCompaction } from './execution-compact-commit.js';
import {
  captureCompactWorldBoundary,
  projectCompactWorldTail,
  retainCompactWorldTail
} from '../runtime/compaction/world-tail.js';
import type { ContextualWorldState } from '../runtime/context/world-state.js';
import type { ExecutionCompactInput } from './execution-compaction-flight.js';
import type { CompactRollouts } from '../runtime/compaction/rollouts.js';
import { compactBaseRetentionTokens } from '../runtime/execution-policy.js';
import {
  compactCut,
  indexAtCompactCut,
  prefixAtCompactCut
} from '../runtime/compaction/prepared.js';
import type { PreparedCompact } from '../session/prepared-compact.js';

type Snapshot = Parameters<typeof generateExecutionCompaction>[0]['snapshot'];

/** Snapshots durable evidence and its request projection separately; adopts only a committed checkpoint. */
export function createExecutionCompaction(ports: {
  readonly recentDialogueLimits?: RecentDialogueLimits | undefined;
  readonly mode: 'run' | 'plan' | 'compact';
  readonly sessionId: string;
  readonly executionId: string;
  readonly turnId: string;
  readonly model: Pick<AgentModelConfiguration, 'id' | 'contextWindowTokens' | 'inputCapabilities'>;
  readonly messages: SessionModelMessage[];
  readonly pendingInputs: Map<string, SessionRecord>;
  readonly messageSources: WeakMap<SessionModelMessage, SessionRecord>;
  readonly modelContext: Pick<
    ReturnType<typeof createExecutionModelContext>,
    'worldState' | 'replaceCompactMessages' | 'adoptCompactCheckpoint' | 'modelWork'
  >;
  readonly resourceInput: Pick<ResourceInputProjection, 'captureReplay' | 'checkpoint'>;
  readonly store: Pick<SessionStore, 'compact' | 'append'>;
  readonly history: {
    readonly base: string | undefined;
    readonly prepared?: PreparedCompact | undefined;
    readonly lastPreparedCut?: PreparedCompact['cut'] | undefined;
  };
  readonly coordinator: Pick<CompactCoordinator, 'waiting' | 'waitAnnounced' | 'publishHistory'>;
  readonly rollouts: Pick<
    CompactRollouts,
    'end' | 'retentionStart' | 'retainedBoundaries' | 'rebase'
  >;
  boundary(): number;
  updateBoundary(value: number): void;
  snapshotTools(): readonly ClientToolDefinition[];
  projectRequest(
    history: readonly SessionModelMessage[],
    tools: readonly ClientToolDefinition[],
    worldEntries: Readonly<ContextualWorldState['entries']>
  ): Pick<SessionModelRequest, 'messages' | 'tools'>;
  usage(): Snapshot['latestUsage'];
  effort(): Snapshot['reasoningEffort'];
  environment(): EnvironmentContextState;
  compose(
    tools: readonly ClientToolDefinition[]
  ): Promise<Parameters<typeof splitContextualPrompt>[0]>;
  generate(
    snapshot: Snapshot,
    compactionId: string,
    signal: AbortSignal
  ): ReturnType<typeof generateExecutionCompaction>;
  retainedResources(): Promise<string | undefined>;
  withProjection<T>(action: () => Promise<T>): Promise<T>;
  pendingDiscoveryNames(message: SessionModelMessage): readonly string[];
  recordCommit(recordId: string): void;
  invalidateContext(error: unknown): void;
  ensureCompactTailSource(): Promise<void>;
  invalidateUsage(): void;
  emit(event: ExecutionEventPayload): Promise<void>;
}) {
  let { prepared, base, lastPreparedCut } = ports.history;
  let gcGeneration: string | undefined;
  let attemptedGeneration: string | null | undefined;
  const preparedId = () =>
    prepared && indexAtCompactCut(ports.messages, ports.messageSources, prepared.cut) !== -1
      ? prepared.id
      : undefined;
  const hasEvidence = (message: SessionModelMessage) =>
    message.role !== 'user' ||
    message.contextKind === undefined ||
    message.contextKind === 'summary';
  const prefixHasEvidence = (end: number, requireRaw = false) => {
    for (let i = end - 1; i >= 0; i--) {
      const message = ports.messages[i]!;
      // Re-summarizing only the IR (and its bounded input receipts) frees no working history.
      if (requireRaw && message.contextKind === 'summary') return false;
      if (hasEvidence(message)) return true;
    }
    return false;
  };
  const selectCut = (input: ExecutionCompactInput, manual: boolean) => {
    const { messages, rollouts } = ports;
    let cutoff = Math.min(ports.boundary(), messages.length);
    // A switch queued for the first request belongs to the unprocessed input,
    // not to the history being summarized (including overflow recovery).
    if (ports.modelContext.modelWork().pendingModelSwitch) {
      const handoff = messages.findLastIndex(
        (message) => message.modelSwitch === ports.executionId
      );
      if (handoff >= 0) cutoff = Math.min(cutoff, handoff);
    }
    let latest = cutoff;
    if (!manual) {
      // Leave pending user input intact even when context rows follow its text.
      for (let i = cutoff - 1; i >= 0; i--) {
        const message = messages[i]!;
        if (message.role !== 'user' || message.contextKind === 'summary') break;
        if (message.contextKind === undefined) latest = i;
      }
    }
    const end = input.speculative ? Math.min(rollouts.end, latest) : latest;
    // Only an explicit request or a Provider rejection may replace the IR alone.
    return prefixHasEvidence(end, !manual && !input.overflowRecovery) ? end : undefined;
  };
  const describeCut = (prefix: readonly SessionModelMessage[]) => {
    let anchorRecordId: string | undefined;
    for (let i = prefix.length - 1; i >= 0 && anchorRecordId === undefined; i--) {
      const message = prefix[i]!;
      anchorRecordId = ports.messageSources.get(message)?.recordId ?? message.metadata?.recordId;
    }
    const anchor = compactSnapshotAnchor(prefix, ports.messageSources);
    return { ...(anchorRecordId ? { anchorRecordId } : {}), ...(anchor ? { anchor } : {}) };
  };
  const run = async (
    input: ExecutionCompactInput,
    signal: AbortSignal,
    prepare: () => Promise<void>,
    compactionId: string
  ): Promise<boolean> => {
    const { messages, modelContext } = ports;
    if (messages.length < 2) return false;
    const manual = ports.mode === 'compact' || input.manual === true;
    // Decide after middleware: a prepared summary cannot honor a new focus.
    const focus = input.focus?.trim() || DEFAULT_COMPACTION_FOCUS;
    const ready = (manual ? focus === DEFAULT_COMPACTION_FOCUS : input.usePrepared)
      ? prepared
      : undefined;
    const savedPrefix = ready && prefixAtCompactCut(messages, ports.messageSources, ready.cut);
    const saved = savedPrefix ? ready : undefined;
    const snapshotEnd = saved ? undefined : selectCut(input, manual);
    const prefix =
      savedPrefix ?? (snapshotEnd === undefined ? undefined : messages.slice(0, snapshotEnd));
    if (!prefix) return false;
    const generation = modelContext.worldState.generation;
    const snapshotBase = base;
    const cut = input.speculative ? compactCut(prefix, ports.messageSources) : undefined;
    if (input.speculative && !cut) return false;
    const snapshotWorld = modelContext.worldState;
    // Deliveries at a rollout boundary belong to the next rollout, not this snapshot.
    const worldBoundary =
      saved?.worldBoundary ??
      (input.speculative ? [] : captureCompactWorldBoundary(snapshotWorld, prefix.length));
    const anchor = describeCut(prefix);
    const generate = async () => {
      const evidence = prefix.filter((message) => !message.mcpDiscovery);
      const history = structuredClone(evidence);
      const tools = structuredClone(ports.snapshotTools());
      const request = ports.projectRequest(
        // Keep the original indices for contextual anchors, even for rows omitted by projection.
        prefix,
        tools,
        snapshotWorld.entries.filter(
          (entry) =>
            // An anchor at the old rollout boundary belongs to the next rollout, even
            // for dynamic prompt entries without a delivery ID.
            entry.index < prefix.length || (entry.index === prefix.length && !input.speculative)
        )
      );
      // Freeze the ordinary projection and visual window at the same cut. A speculative
      // Compact must not pick up later rounds or lose the screenshots its reasoning refers to.
      const nativeRequest = ports.model.inputCapabilities.some((c) => c !== 'TEXT')
        ? ports.resourceInput.captureReplay(request.messages)
        : { messages: structuredClone(request.messages) };
      const requestTools = structuredClone(request.tools);
      const usage = ports.usage();
      const effort = ports.effort();
      const composition = splitContextualPrompt(await ports.compose(tools));
      // Composition can yield to a hard-watermark wait. Attach the anchor without reverting its phase.
      const waiting = input.speculative
        ? ports.coordinator.waiting
        : input.async === true && ports.coordinator.waitAnnounced;
      await ports.emit({
        type: 'context.compacting',
        compactionId,
        async: input.async === true && !waiting,
        stage: waiting ? 'WAITING' : 'GENERATING',
        ...anchor
      });
      return ports.generate(
        {
          history,
          nativeRequest,
          system: composition.system,
          ...(composition.systemBlocks === undefined
            ? {}
            : { systemBlocks: composition.systemBlocks }),
          tools: requestTools,
          contextWindowTokens: ports.model.contextWindowTokens,
          latestUsage: usage,
          reasoningEffort: effort,
          ...(input.focus === undefined ? {} : { focus: input.focus }),
          reason: manual ? 'manual' : 'automatic',
          promptCacheKey: ports.sessionId
        },
        compactionId,
        signal
      );
    };
    const candidate = saved ?? (await generate());
    if (cut) {
      await ports.coordinator.publishHistory(() =>
        ports.withProjection(async () => {
          signal.throwIfAborted();
          const currentGeneration = modelContext.worldState.generation;
          // A confirmed GC can replace message objects without moving their closed cut.
          const stale =
            base !== snapshotBase ||
            (currentGeneration === generation
              ? prefix.some((message, index) => messages[index] !== message)
              : currentGeneration !== gcGeneration ||
                indexAtCompactCut(messages, ports.messageSources, cut) === -1);
          if (stale)
            throw new AgentError('MAR_AGENT_COMPACT_STALE', 'The compaction prefix has changed.');
          const value: PreparedCompact = {
            version: 1,
            id: compactionId,
            generation: currentGeneration ?? null,
            cut,
            worldBoundary,
            ...candidate
          };
          await ports.store.append(
            ports.sessionId,
            {
              type: 'compact.prepared',
              payload: value,
              executionId: ports.executionId,
              turnId: ports.turnId
            },
            { signal }
          );
          prepared = value;
          lastPreparedCut = cut;
        })
      );
      if (!ports.coordinator.waiting)
        await ports.emit({
          type: 'context.compacting',
          compactionId,
          async: true,
          stage: 'READY',
          ...anchor
        });
      return false;
    }
    if (!saved && input.async === true && !ports.coordinator.waiting) {
      // Once READY is queued, a checkpoint must not announce another wait for generation.
      // Installation still requires both successful publication and the safe checkpoint.
      await Promise.all([
        ports.emit({
          type: 'context.compacting',
          compactionId,
          async: true,
          stage: 'READY',
          ...anchor
        }),
        prepare()
      ]);
    } else await prepare();
    signal.throwIfAborted();
    const resources = await ports.retainedResources();
    let committed = false;
    let retained: SessionModelMessage[];
    let retainedDialogue = false;
    let retainedWorld: ContextualWorldState['entries'] = [];
    let retainedRolloutBoundaries: number[] = [];
    let installedAnchor = anchor;
    try {
      const result = await commitExecutionCompaction({
        store: ports.store,
        sessionId: ports.sessionId,
        signal,
        prefix,
        messages,
        retainFrom: (snapshotEnd) => {
          if (input.overflowRecovery || (manual && !saved)) return snapshotEnd;
          return ports.rollouts.retentionStart(
            snapshotEnd,
            compactBaseRetentionTokens(ports.model.contextWindowTokens),
            modelContext.worldState,
            worldBoundary,
            // A rolling install must replace some raw history, not just add an IR.
            (start) => prefixHasEvidence(start, true)
          );
        },
        generation,
        messageSources: ports.messageSources,
        checkpoint: (value) => ports.resourceInput.checkpoint(value),
        withProjection: ports.withProjection,
        pendingDiscoveryNames: ports.pendingDiscoveryNames,
        currentGeneration: () => modelContext.worldState.generation,
        recordCommit: (recordId) => {
          committed = true;
          base = recordId;
          prepared = undefined;
          lastPreparedCut = undefined;
          ports.recordCommit(recordId);
        },
        replace: (value, record) => {
          modelContext.replaceCompactMessages(candidate.summary, record, value);
          // The next cut must use the same durable source as a cold restore.
          for (const message of messages) ports.messageSources.set(message, record);
          const retainedStart = messages.length - value.length;
          ports.rollouts.rebase(
            retainedRolloutBoundaries.map((index) => retainedStart + index),
            retainedStart
          );
          ports.updateBoundary(retainedStart);
        },
        draft: async (translateTailAnchor, replacedPrefix) => {
          if (replacedPrefix !== prefix) installedAnchor = describeCut(replacedPrefix);
          const world = modelContext.worldState;
          retainedRolloutBoundaries = ports.rollouts.retainedBoundaries(
            replacedPrefix.length,
            translateTailAnchor
          );
          const worldTail = retainCompactWorldTail(
            world,
            replacedPrefix.length,
            replacedPrefix === prefix ? worldBoundary : [],
            // The replacement prefix is one environment update and one summary message.
            (index) => 2 + translateTailAnchor(index)
          );
          if (worldTail.entries.length) await ports.ensureCompactTailSource();
          retainedWorld = projectCompactWorldTail(world, worldTail);
          // A provider overflow retry must free space even if only the handoff remains.
          const dialogue = selectRecentDialogue(replacedPrefix, ports.messageSources, {
            limits: ports.recentDialogueLimits,
            overflowRecovery: input.overflowRecovery
          });
          retainedDialogue = dialogue.recentDialogue.length > 0;
          return {
            summary: candidate.summary,
            ...dialogue,
            // Installation and generation can belong to different operations; persist both before emitting progress.
            compactionId,
            ...(saved === undefined ? {} : { preparedCompactId: saved.id }),
            retainedRolloutBoundaries,
            worldTail,
            pendingInputs: [...ports.pendingInputs.values()],
            snapshotMessageCount: prefix.length,
            ...(anchor.anchorRecordId ? { snapshotRecordId: anchor.anchorRecordId } : {}),
            automatic: !manual,
            environment: ports.environment(),
            modelId: ports.model.id,
            ...modelContext.modelWork(),
            contextWindowTokens: ports.model.contextWindowTokens,
            ...(candidate.usage === undefined ? {} : { usage: candidate.usage }),
            executionId: ports.executionId,
            turnId: ports.turnId
          };
        }
      });
      if (!result) return false;
      retained = result.retained;
      await modelContext.adoptCompactCheckpoint(result.record.recordId, resources, retainedWorld);
      ports.invalidateUsage();
    } catch (error) {
      if (committed) ports.invalidateContext(error);
      throw error;
    }
    await ports.emit({
      type: 'context.compacted',
      compactionId,
      async: input.async === true || (!manual && saved !== undefined),
      retainedContext: retainedDialogue || retained.length > 0 || retainedWorld.length > 0,
      ...installedAnchor
    });
    return true;
  };
  return {
    run,
    preparedId,
    rebaseAfterGc() {
      // Hard media GC can rebuild the projection during speculation without consuming the candidate.
      gcGeneration = ports.modelContext.worldState.generation;
    },
    canReclaim: () => selectCut({}, false) !== undefined,
    reservePreparation: () => {
      const generation = ports.modelContext.worldState.generation ?? null;
      if (attemptedGeneration === generation || preparedId() !== undefined) return false;
      const selected = selectCut({ speculative: true }, false);
      if (selected === undefined) return false;
      const last = ports.messages[selected - 1]!;
      if (last.contextKind === 'historical_summary') return false;
      const cut = compactCut(ports.messages, ports.messageSources, selected);
      if (
        !cut ||
        (cut.recordId === lastPreparedCut?.recordId &&
          cut.occurrence === lastPreparedCut.occurrence)
      )
        return false;
      attemptedGeneration = generation;
      return true;
    }
  };
}
