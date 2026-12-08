import { splitContextualPrompt } from '../runtime/context/contextual-blocks.js';
import { AgentError } from '../error.js';
import { compactSnapshotAnchor } from '../runtime/compaction/retained-context.js';
import { buildCompactedHistory, DEFAULT_COMPACTION_FOCUS } from '../runtime/compaction/history.js';
import type { SessionModelMessage, SessionModelRequest } from '../session/model-request.js';
import type { SessionRecord } from '../session/record-contract.js';
import type { SessionStore } from '../session/store/contracts.js';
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
import {
  compactCut,
  prefixAtCompactCut,
  type PreparedCompact
} from '../runtime/compaction/prepared.js';

type Snapshot = Parameters<typeof generateExecutionCompaction>[0]['snapshot'];

/** Snapshots durable evidence and its request projection separately; adopts only a committed checkpoint. */
export function createExecutionCompaction(ports: {
  readonly mode: 'run' | 'plan' | 'compact';
  readonly sessionId: string;
  readonly executionId: string;
  readonly turnId: string;
  readonly model: { readonly id: string; readonly contextWindowTokens: number };
  readonly messages: SessionModelMessage[];
  readonly pendingInputs: Map<string, SessionRecord>;
  readonly messageSources: WeakMap<SessionModelMessage, SessionRecord>;
  readonly modelContext: Pick<
    ReturnType<typeof createExecutionModelContext>,
    'worldState' | 'compactInputs' | 'replaceCompactMessages' | 'adoptCompactCheckpoint'
  >;
  readonly resourceInput: Pick<ResourceInputProjection, 'checkpoint'>;
  readonly store: Pick<SessionStore, 'compact' | 'append'>;
  readonly prepared?: PreparedCompact | undefined;
  readonly coordinator: Pick<CompactCoordinator, 'waiting'>;
  readonly userTokenLimit: number;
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
  const restored =
    ports.prepared && prefixAtCompactCut(ports.messages, ports.messageSources, ports.prepared.cut);
  let prepared =
    restored && ports.prepared ? { value: ports.prepared, prefix: restored } : undefined;
  const validPrepared = () =>
    prepared?.value.generation === (ports.modelContext.worldState.generation ?? null)
      ? prepared
      : undefined;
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
    const saved = (manual ? focus === DEFAULT_COMPACTION_FOCUS : input.usePrepared)
      ? validPrepared()
      : undefined;
    const cutoff = Math.min(ports.boundary(), messages.length);
    const current = messages[cutoff - 1];
    const retainCurrent = !manual && current?.role === 'user' && current.contextKind === undefined;
    const hasEvidence = (history: readonly SessionModelMessage[]) =>
      history.some(
        (message) =>
          message.role !== 'user' ||
          message.contextKind === undefined ||
          message.contextKind === 'summary'
      );
    let prefix = saved?.prefix ?? messages.slice(0, cutoff - (retainCurrent ? 1 : 0));
    if (!hasEvidence(prefix) && input.speculative && input.acceptedBoundary && retainCurrent)
      prefix = messages.slice(0, cutoff);
    if (!hasEvidence(prefix)) return false;
    const generation = modelContext.worldState.generation;
    const cut = input.speculative ? compactCut(prefix, ports.messageSources) : undefined;
    if (input.speculative && !cut) return false;
    const snapshotWorld = modelContext.worldState;
    const worldBoundary =
      saved?.value.worldBoundary ?? captureCompactWorldBoundary(snapshotWorld, prefix.length);
    const anchorRecordId = prefix
      .map((message) => ports.messageSources.get(message)?.recordId ?? message.metadata?.recordId)
      .findLast((id) => id !== undefined);
    const visibleAnchor = compactSnapshotAnchor(prefix, ports.messageSources);
    const anchor = {
      ...(anchorRecordId ? { anchorRecordId } : {}),
      ...(visibleAnchor ? { anchor: visibleAnchor } : {})
    };
    const generate = async () => {
      const history = structuredClone(prefix.filter((message) => !message.mcpDiscovery)).map(
        ({ images: _images, ...message }) => message
      );
      const tools = structuredClone(ports.snapshotTools());
      const request = structuredClone(
        ports.projectRequest(
          history,
          tools,
          snapshotWorld.entries.filter((entry) => !entry.deliveryId || entry.index <= prefix.length)
        )
      );
      const usage = ports.usage();
      const effort = ports.effort();
      const composition = splitContextualPrompt(await ports.compose(tools));
      await ports.emit({
        type: 'context.compacting',
        compactionId,
        async: input.async === true && !(input.speculative && ports.coordinator.waiting),
        stage: input.speculative && ports.coordinator.waiting ? 'WAITING' : 'GENERATING',
        ...anchor
      });
      return ports.generate(
        {
          history,
          requestMessages: request.messages,
          system: composition.system,
          ...(composition.systemBlocks === undefined
            ? {}
            : { systemBlocks: composition.systemBlocks }),
          tools: request.tools,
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
    const candidate = saved?.value ?? (await generate());
    if (cut) {
      const value: PreparedCompact = {
        version: 1,
        id: compactionId,
        generation: generation ?? null,
        cut,
        worldBoundary,
        ...candidate
      };
      await ports.withProjection(async () => {
        signal.throwIfAborted();
        // A candidate is an append-only receipt, not a model/usage checkpoint.
        if (
          modelContext.worldState.generation !== generation ||
          prefix.some((message, index) => messages[index] !== message)
        )
          throw new AgentError('MAR_AGENT_COMPACT_STALE', 'The compaction prefix has changed.');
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
        prepared = { value, prefix };
      });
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
      await ports.emit({
        type: 'context.compacting',
        compactionId,
        async: true,
        stage: 'READY',
        ...anchor
      });
    }
    await prepare();
    signal.throwIfAborted();
    const resources = await ports.retainedResources();
    let replacementHistory!: ReturnType<typeof buildCompactedHistory>;
    let committed = false;
    let retained: SessionModelMessage[];
    let retainedWorld: ContextualWorldState['entries'] = [];
    try {
      const result = await commitExecutionCompaction({
        store: ports.store,
        sessionId: ports.sessionId,
        signal,
        prefix,
        messages,
        generation,
        messageSources: ports.messageSources,
        checkpoint: (value) => ports.resourceInput.checkpoint(value),
        withProjection: ports.withProjection,
        pendingDiscoveryNames: ports.pendingDiscoveryNames,
        currentGeneration: () => modelContext.worldState.generation,
        recordCommit: (recordId) => {
          committed = true;
          ports.recordCommit(recordId);
        },
        replace: (value, record) => {
          modelContext.replaceCompactMessages(replacementHistory, value);
          // The next cut must use the same durable source as a cold restore.
          for (const message of messages) ports.messageSources.set(message, record);
          ports.updateBoundary(messages.length - value.length);
        },
        draft: async (translateTailAnchor) => {
          replacementHistory = buildCompactedHistory(
            candidate.summary,
            modelContext.compactInputs(prefix),
            ports.userTokenLimit
          );
          const world = modelContext.worldState;
          const worldTail = retainCompactWorldTail(
            world,
            prefix.length,
            worldBoundary,
            (index) => 1 + replacementHistory.length + translateTailAnchor(index)
          );
          if (worldTail.entries.length) await ports.ensureCompactTailSource();
          retainedWorld = projectCompactWorldTail(world, worldTail);
          return {
            summary: candidate.summary,
            replacementHistory,
            worldTail,
            pendingInputs: [...ports.pendingInputs.values()],
            snapshotMessageCount: prefix.length,
            ...(anchorRecordId ? { snapshotRecordId: anchorRecordId } : {}),
            automatic: !manual,
            environment: ports.environment(),
            modelId: ports.model.id,
            contextWindowTokens: ports.model.contextWindowTokens,
            ...(candidate.usage === undefined ? {} : { usage: candidate.usage }),
            executionId: ports.executionId,
            turnId: ports.turnId
          };
        }
      });
      if (!result) return false;
      prepared = undefined;
      retained = result.retained;
      await modelContext.adoptCompactCheckpoint(
        result.record.recordId,
        replacementHistory,
        retained,
        resources,
        retainedWorld
      );
      ports.invalidateUsage();
    } catch (error) {
      if (committed) ports.invalidateContext(error);
      throw error;
    }
    await ports.emit({
      type: 'context.compacted',
      compactionId,
      async: input.async === true || (!manual && saved !== undefined),
      retainedContext: retained.length > 0 || retainedWorld.length > 0,
      ...anchor
    });
    return true;
  };
  return { run, preparedId: () => validPrepared()?.value.id };
}
