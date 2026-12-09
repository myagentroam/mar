import { isDeepStrictEqual } from 'node:util';
import { restoreMessages } from '../runtime/context/restore.js';
import {
  contextualInstructionInsertIndex,
  latestContextualWorldStateGeneration,
  resetContextualWorldState,
  updateContextualWorldState,
  updatePromptWorldState,
  type ContextualWorldState
} from '../runtime/context/world-state.js';
import { environmentContextUpdate } from '../runtime/context/environment.js';
import type { EnvironmentContextState } from '../prompts/core.js';
import {
  compactedHistoryMessages,
  type buildCompactedHistory
} from '../runtime/compaction/history.js';
import { compactSummaryFromCheckpoint } from '../session/record-projection.js';
import type { CompactUserInput, SessionRecord } from '../session/record-contract.js';
import type { SessionStore } from '../session/store/contracts.js';
import type { SessionModelMessage as ModelMessage } from '../session/model-request.js';
import type { ContextGcCommitResult } from '../runtime/context/gc-runtime.js';
import type { ResourceInputProjection } from './resource-input.js';
import { CompactRollouts, MODEL_ROLLOUT_CLOSED } from '../runtime/compaction/rollouts.js';

interface ExecutionModelContextPorts {
  readonly restored: Awaited<ReturnType<typeof restoreMessages>>;
  readonly supportsImages: boolean;
  readonly initialContextualWorldState: ContextualWorldState;
  readonly store: Parameters<typeof restoreMessages>[0] & Pick<SessionStore, 'append'>;
  readonly sessionId: string;
  readonly executionId: string;
  readonly turnId: string;
  readonly mode: 'run' | 'plan' | 'compact';
  readonly contextRecords: readonly SessionRecord[];
  readonly contextualWorldStateGeneration: string | undefined;
  readonly compactMayContainAgentInstructions: boolean;
  readonly messageSources: WeakMap<ModelMessage, SessionRecord>;
  persistWorldState(
    state: ContextualWorldState,
    options?: { readonly deliveredSkills?: ReadonlyMap<string, string>; readonly checkpoint?: true }
  ): Promise<void>;
  environment(): EnvironmentContextState;
  instructionSnapshot(): string | undefined;
  renderInstructions(previous: boolean): string | undefined;
  retainedResourceSnapshot(): Promise<string | undefined>;
  mcpNavigation(): string | undefined;
  skillNavigation(): string | undefined;
  reportSidecarFailure(): void;
  resetGc(): void;
  restoreMcp(): void;
  resetContinuation(): void;
  replaceResources(messages: ModelMessage[]): void;
  adoptGcResources(state: Parameters<ResourceInputProjection['adoptGc']>[0]): void;
  clearAppendedMessages(): void;
  appendedAfter(boundary: number, restoredIds: ReadonlySet<string>): ModelMessage[];
}

/** Execution-owned live history and projections derived from committed Session records. */
export function createExecutionModelContext(ports: ExecutionModelContextPorts) {
  const {
    restored,
    initialContextualWorldState,
    store,
    sessionId,
    executionId,
    turnId,
    mode,
    contextRecords,
    contextualWorldStateGeneration,
    compactMayContainAgentInstructions,
    messageSources
  } = ports;

  const messages = restored.messages;
  let userMessages = [...restored.userMessages];
  let recordedEnvironment = restored.environmentState;
  let instructionInsertIndex = 0;
  let worldState = initialContextualWorldState;
  const rollouts = new CompactRollouts(messages, ports.supportsImages);
  rollouts.reset(restored.rolloutBoundaries, worldState);
  const commitWorldState = async (
    next: ContextualWorldState,
    deliveredSkills?: ReadonlyMap<string, string>
  ) => {
    await ports.persistWorldState(next, deliveredSkills ? { deliveredSkills } : undefined);
    worldState = next;
  };
  const resetCompactWorldState = async (
    generation: string,
    retainedWorld: ContextualWorldState['entries'],
    committed?: { readonly resources: string | undefined }
  ) => {
    instructionInsertIndex = contextualInstructionInsertIndex(messages);
    const next = resetContextualWorldState(generation, instructionInsertIndex, {
      instructionSnapshot: ports.instructionSnapshot(),
      instructionContent: ports.renderInstructions(true),
      resourceSnapshot: committed ? committed.resources : await ports.retainedResourceSnapshot()
    });
    next.entries.push(...retainedWorld);
    if (!committed) await commitWorldState(next);
    else {
      // The checkpoint is authoritative; its sidecar is recoverable on restart.
      worldState = next;
      try {
        await ports.persistWorldState(next, { checkpoint: true });
      } catch {
        ports.reportSidecarFailure();
      }
    }
  };
  const recordEnvironment = async () => {
    const message = environmentContextUpdate(ports.environment(), recordedEnvironment);
    if (!message) return;
    const record = await store.append(sessionId, {
      type: 'context.environment',
      payload: { version: 1, state: ports.environment() },
      executionId,
      turnId
    });
    messages.push(message);
    messageSources.set(message, record);
    recordedEnvironment = ports.environment();
  };
  const syncCatalogWorldState = async (index = instructionInsertIndex) => {
    const skillSnapshot = ports.skillNavigation();
    const mcpSnapshot = ports.mcpNavigation();
    const catalogs = [
      {
        kind: 'skills' as const,
        previous: worldState.skillSnapshot,
        current: skillSnapshot,
        empty: 'No skills remain available.'
      },
      {
        kind: 'mcp' as const,
        previous: worldState.mcpSnapshot,
        current: mcpSnapshot,
        empty: '<mcp_catalog>No deferred MCP tools remain.</mcp_catalog>'
      }
    ];
    const changes = catalogs.filter((catalog) => catalog.previous !== catalog.current);
    if (!changes.length) return;
    const next: ContextualWorldState = {
      ...worldState,
      skillSnapshot,
      mcpSnapshot,
      entries: [
        ...worldState.entries,
        ...changes.map(({ kind, current, empty }) => ({ index, kind, content: current ?? empty }))
      ]
    };
    await commitWorldState(next);
  };
  return {
    messages,
    rollouts,
    async closeRollout(signal: AbortSignal) {
      signal.throwIfAborted();
      await store.append(
        sessionId,
        {
          type: MODEL_ROLLOUT_CLOSED,
          payload: {},
          executionId,
          turnId
        },
        { signal }
      );
      rollouts.close(worldState);
    },
    get worldState(): ContextualWorldState {
      return worldState;
    },
    commitWorldState,
    recordEnvironment,
    syncCatalogWorldState,
    rememberInput(input: CompactUserInput) {
      userMessages.push(input);
    },
    compactInputs(prefix: readonly ModelMessage[]) {
      return userMessages.filter((entry) =>
        prefix.some(
          (message) =>
            message.role === 'user' &&
            message.contextKind === undefined &&
            (entry.metadata?.recordId
              ? message.metadata?.recordId === entry.metadata.recordId
              : message.content === entry.content)
        )
      );
    },
    async initializeWorldState() {
      instructionInsertIndex =
        mode === 'compact' ? contextualInstructionInsertIndex(messages) : messages.length;
      const restoringCompact = contextRecords.some(
        (record) =>
          record.recordId === contextualWorldStateGeneration &&
          compactSummaryFromCheckpoint(record) !== undefined
      );
      // A stale GC sidecar recovers Skill entries without their pre-GC anchors.
      if (!worldState.initialized && !restoringCompact && worldState.entries.length)
        worldState = {
          ...worldState,
          entries: worldState.entries.map((entry) => ({ ...entry, index: messages.length }))
        };
      // Only the latest Compact may rebuild missing sidecar resources, never a GC boundary.
      if (!worldState.initialized && restoringCompact)
        await resetCompactWorldState(contextualWorldStateGeneration!, worldState.entries);
      const nextInstructionWorldState = updateContextualWorldState(
        worldState,
        instructionInsertIndex,
        {
          instructionSnapshot: ports.instructionSnapshot(),
          instructionContent: ports.renderInstructions(
            compactMayContainAgentInstructions || worldState.instructionSnapshot !== undefined
          )
        }
      );
      if (!isDeepStrictEqual(worldState, nextInstructionWorldState))
        await commitWorldState(nextInstructionWorldState);
      // Compact can run before normal prompt composition after an upgrade.
      // Revoke retired SDK instructions before either path projects the world state.
      if (worldState.promptSnapshot !== undefined) {
        const isRetiredSdkPrompt = (part: { id: string; source: string }) =>
          part.source === 'sdk' && (part.id === 'core:long-running' || part.id === 'core:tools');
        // A manual Compact's instruction anchor may precede the last Run's prompt blocks.
        const retiredPromptAnchor = worldState.entries.reduce(
          (anchor, entry) =>
            entry.block && isRetiredSdkPrompt(entry.block) ? Math.max(anchor, entry.index) : anchor,
          instructionInsertIndex
        );
        const migrated = updatePromptWorldState(
          worldState,
          retiredPromptAnchor,
          worldState.promptSnapshot.filter(
            (part) => part.id !== 'core:skill-catalog' && !isRetiredSdkPrompt(part)
          )
        );
        if (migrated !== worldState) await commitWorldState(migrated);
      }
    },
    // Must run inside the existing writer/projection commit window.
    replaceCompactMessages(
      replacementHistory: ReturnType<typeof buildCompactedHistory>,
      retainedModelContext: readonly ModelMessage[]
    ) {
      messages.splice(
        0,
        messages.length,
        environmentContextUpdate(ports.environment())!,
        ...compactedHistoryMessages(replacementHistory),
        ...retainedModelContext
      );
      ports.clearAppendedMessages();
      ports.replaceResources(messages);
      ports.resetContinuation();
    },
    // Derived state follows the committed splice, never delays it past the writer window.
    async adoptCompactCheckpoint(
      recordId: string,
      replacementHistory: ReturnType<typeof buildCompactedHistory>,
      retainedModelContext: readonly ModelMessage[],
      resources: string | undefined,
      retainedWorld: ContextualWorldState['entries']
    ) {
      ports.resetGc();
      ports.restoreMcp();
      recordedEnvironment = ports.environment();
      userMessages = replacementHistory
        .filter((message) => message.kind !== 'summary')
        .map((message) => ({
          content: message.content,
          ...(message.metadata ? { metadata: { ...message.metadata } } : {})
        }));
      userMessages.push(
        ...retainedModelContext
          .filter((message) => message.role === 'user' && message.contextKind === undefined)
          .map((message) => ({
            content: message.content,
            ...(message.metadata ? { metadata: message.metadata } : {})
          }))
      );
      await resetCompactWorldState(recordId, retainedWorld, { resources });
    },
    async adoptGcCheckpoint(committed: ContextGcCommitResult, appendBoundary: number) {
      ports.resetContinuation();
      const refreshed = await restoreMessages(store, sessionId, committed.records, {
        includeImages: true,
        currentTurnId: turnId,
        messageSources,
        projection: committed.projection
      });
      const restoredIds = new Set(committed.records.map((record) => record.recordId));
      const lateMessages = ports.appendedAfter(appendBoundary, restoredIds);
      messages.splice(0, messages.length, ...refreshed.messages, ...lateMessages);
      ports.replaceResources(messages);
      ports.adoptGcResources(committed.projection.checkpoint?.inlineMedia?.state);
      ports.restoreMcp();
      recordedEnvironment = refreshed.environmentState;
      userMessages = [...refreshed.userMessages];
      instructionInsertIndex = contextualInstructionInsertIndex(messages);
      const next = resetContextualWorldState(
        latestContextualWorldStateGeneration(committed.records),
        instructionInsertIndex,
        {
          instructionSnapshot: ports.instructionSnapshot(),
          instructionContent: ports.renderInstructions(
            committed.records.some((record) => compactSummaryFromCheckpoint(record) !== undefined)
          )
        }
      );
      // GC replaces durable history, not the current Skill guidance. Re-anchor
      // the private entries in the new generation, outside any tool batch.
      next.entries.push(
        ...worldState.entries
          .filter((entry) => entry.kind === 'loaded-skill')
          .map((entry) => ({ ...entry, index: messages.length }))
      );
      await commitWorldState(next);
      rollouts.reset(refreshed.rolloutBoundaries, worldState);
    }
  };
}
