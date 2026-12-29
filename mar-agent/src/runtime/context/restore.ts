import type { SessionModelMessage as ModelMessage } from '../../session/model-request.js';
import { AgentError } from '../../error.js';
import type { SessionStore } from '../../session/store/contracts.js';
import { appliedInputRecord, pendingDeferredInputs } from '../../session/deferred-input.js';

import type { ModelImage } from '../../model/image.js';
import {
  compactSummaryFromCheckpoint,
  replacementHistoryFromCheckpoint,
  inputMetadataFromRecord
} from '../../session/record-projection.js';
import {
  compactedHistoryMessages,
  compactSummaryMessage,
  historicalCompactSummary
} from '../compaction/history.js';
import { retainedGcId } from '../../session/context-gc-tail.js';
import { restoreCompactTail } from '../compaction/retained-context.js';
import { MODEL_ROLLOUT_CLOSED, retainedRolloutOffsets } from '../compaction/rollouts.js';
import type { EnvironmentContextState } from './contracts.js';
import { environmentContextUpdate, restoreEnvironmentState } from './environment.js';
import {
  buildContextProjection,
  providerToolCallId,
  type ContextProjection
} from './projection.js';
import type { SessionRecord } from '../../session/record-contract.js';
import { parsePreparedCompact } from '../../session/prepared-compact.js';

type RestoreStore = Pick<SessionStore, 'readResource' | 'readInputImages'>;

export async function readResourceImages(
  store: Pick<SessionStore, 'readResource'>,
  sessionId: string,
  images: readonly ModelImage[]
): Promise<ModelImage[]> {
  return Promise.all(
    images.map(async (image) => {
      const resource =
        image.resourceId === undefined
          ? undefined
          : await store.readResource(sessionId, image.resourceId);
      if (!resource)
        throw new AgentError(
          'MAR_AGENT_SESSION_CORRUPT',
          'Session input images cannot be fully restored.'
        );
      return { ...image, dataBase64: resource.dataBase64 };
    })
  );
}

export async function restoreMessages(
  store: RestoreStore,
  sessionId: string,
  records: readonly SessionRecord[],
  options: {
    includeImages: boolean;
    strictImages?: boolean;
    currentTurnId?: string;
    activeExecutionId?: string;
    projection?: ContextProjection;
    messageSources?: WeakMap<
      ModelMessage,
      import('../../session/record-contract.js').SessionRecord
    >;
  }
) {
  const messages: ModelMessage[] = [];
  const outcomes = new Map<string, { isError: boolean; result?: unknown }>();
  const toolOutcomes = new WeakMap<ModelMessage, { isError: boolean; result?: unknown }>();
  const projection =
    options.projection ?? buildContextProjection(records, undefined, options.activeExecutionId);
  const summaries = new Map<
    string,
    { record: SessionRecord; value: NonNullable<ReturnType<typeof parsePreparedCompact>> }[]
  >();
  const receipts = new Set(projection.checkpoint?.summaryReceipts);
  if (receipts.size)
    for (const record of records) {
      if (!receipts.has(record.sequence)) continue;
      const value = parsePreparedCompact(record);
      if (!value) continue;
      const notes = summaries.get(value.cut.recordId) ?? [];
      notes.push({ record, value });
      summaries.set(value.cut.recordId, notes);
    }
  let ignoredImages = 0;
  let currentTurnUserIndex: number | undefined;
  let environmentState: EnvironmentContextState | undefined;
  let lastReprojectedContextRecordId: string | undefined;
  let rolloutBoundaries: number[] = [];
  let rolloutBaseline = 0;
  const pendingInputs = pendingDeferredInputs(records);
  const unresolved = unresolvedEarlyDispatches(records);
  // An input can be received before Compact and applied after it. Never use the checkpoint clock.
  const userReceipts = new Map<string, string>();
  for (const record of records) {
    if (record.type === 'turn.user') userReceipts.set(record.recordId, record.timestamp);
    const messageStart = messages.length;
    const applied = appliedInputRecord(record);
    const inputRecord = applied ?? record;
    const payload = inputRecord.payload as Record<string, unknown>;
    const unresolvedDispatch = unresolved.get(record.recordId);
    // Upgrade starts observing from the first new Execution, without interpreting legacy diagnostics.
    if (record.type === 'execution.started' && rolloutBoundaries.length === 0)
      rolloutBaseline = messages.length;
    if (record.type === MODEL_ROLLOUT_CLOSED) {
      if (rolloutBoundaries.length === 0) rolloutBoundaries.push(rolloutBaseline);
      rolloutBoundaries.push(messages.length);
    }
    if (
      (record.type === 'tool.completed' || record.type === 'tool.failed') &&
      typeof payload.callId === 'string'
    ) {
      const result = record.type === 'tool.failed' ? payload.message : payload.data;
      outcomes.set(JSON.stringify([record.executionId, payload.callId]), {
        isError: record.type === 'tool.failed',
        ...(result === undefined ? {} : { result: structuredClone(result) })
      });
    }
    const compactSummary = compactSummaryFromCheckpoint(record);
    if (
      (applied ||
        ((record.type === 'turn.user' || record.type === 'extension.input') &&
          payload.deferred !== true &&
          payload.initialReceipt !== true)) &&
      typeof payload.prompt === 'string'
    ) {
      const content = typeof payload.modelText === 'string' ? payload.modelText : payload.prompt;
      const metadata = inputMetadataFromRecord(inputRecord, userReceipts.get(inputRecord.recordId));
      let images = [] as Awaited<ReturnType<RestoreStore['readInputImages']>>;
      if (options.includeImages)
        try {
          images = await store.readInputImages(sessionId, payload.images);
          if (
            options.strictImages &&
            Array.isArray(payload.images) &&
            images.length !==
              payload.images.filter((image) => image?.resourceInputVersion === 1).length
          )
            throw new AgentError(
              'MAR_AGENT_SESSION_CORRUPT',
              'Session input images cannot be fully restored.'
            );
        } catch (error) {
          if (options.strictImages) throw error;
          if (!(error instanceof AgentError) || error.code !== 'MAR_AGENT_SESSION_CORRUPT')
            throw error;
          ignoredImages += Array.isArray(payload.images) ? payload.images.length : 1;
        }
      if (record.turnId === options.currentTurnId && currentTurnUserIndex === undefined)
        currentTurnUserIndex = messages.length;
      messages.push({
        role: 'user',
        content,
        metadata,
        ...(images.length ? { images } : {})
      });
      const context = payload.modelContext ?? payload.context;
      if (payload.contextRecords !== true && Array.isArray(context))
        for (const text of context)
          if (typeof text === 'string')
            messages.push({ role: 'user', content: text, contextKind: 'contextual' });
    } else if (record.type === 'input.context') {
      if (Array.isArray(payload.modelContext))
        for (const text of payload.modelContext)
          if (typeof text === 'string')
            messages.push({ role: 'user', content: text, contextKind: 'contextual' });
    } else if (
      (record.type === 'message.completed' || record.type === 'plan.completed') &&
      typeof payload.text === 'string'
    ) {
      // A live plan answer is one assistant message; its persisted display is split.
      if (record.type === 'plan.completed') lastReprojectedContextRecordId = record.recordId;
      messages.push({
        role: 'assistant',
        content: payload.text,
        ...(payload.phase === 'commentary' ? { commentary: true } : {})
      });
    } else if (compactSummary !== undefined) {
      // pendingDeferredInputs has already validated the checkpoint receipts.
      if (Array.isArray(payload.pendingInputs))
        for (const item of payload.pendingInputs) userReceipts.set(item.recordId, item.timestamp);
      lastReprojectedContextRecordId = undefined;
      environmentState = restoreEnvironmentState({ version: 1, state: payload.environment });
      if (environmentState) messages.push(environmentContextUpdate(environmentState)!);
      const history = replacementHistoryFromCheckpoint(record);
      if (history) messages.push(...compactedHistoryMessages(history));
      else messages.push(compactSummaryMessage(compactSummary, record));
      const retained = Array.isArray(payload.retainedModelContext)
        ? payload.retainedModelContext
        : [];
      const offsets = retainedRolloutOffsets(payload.retainedRolloutBoundaries, retained.length);
      rolloutBoundaries = [];
      rolloutBaseline = messages.length;
      let offsetIndex = 0;
      for (let i = 0; i <= retained.length; i++) {
        while (offsets[offsetIndex] === i) {
          rolloutBoundaries.push(messages.length);
          offsetIndex++;
        }
        const item = retained[i];
        if (!item || typeof item !== 'object') continue;
        // Non-tool tail rows may not have a GC evidence entry.
        if (projection.workHistory.hidesBoundary(item.modelSwitch, options.activeExecutionId))
          continue;
        const id = retainedGcId(record, i);
        const message = projection.byRecordId.has(id)
          ? projection.byRecordId.get(id)
          : restoreCompactTail(item);
        if (message) {
          if (options.includeImages && (item as Record<string, unknown>).inputRef !== undefined) {
            const input = appliedInputRecord({
              ...record,
              type: 'model.context',
              payload: item
            })!;
            const images = await store.readInputImages(
              sessionId,
              (input.payload as Record<string, unknown>).images
            );
            if (images.length) message.images = images;
          }
          messages.push(message);
        }
      }
    } else if (record.type === 'context.environment') {
      const current = restoreEnvironmentState(payload);
      if (current) {
        const message = environmentContextUpdate(current, environmentState);
        if (message) messages.push(message);
        environmentState = current;
      }
    } else if (unresolvedDispatch) {
      // The provider may never have sent the native call item. Do not synthesize a protocol item.
      const call = JSON.stringify(unresolvedDispatch.callId);
      const location =
        unresolvedDispatch.startedSequence === undefined
          ? `tool.early_admitted session record #${unresolvedDispatch.admittedSequence}`
          : `tool.started session record #${unresolvedDispatch.startedSequence}`;
      messages.push({
        role: 'user',
        contextKind: 'contextual',
        content: `A previously admitted run_command (call ID ${call}; ${location}) may have run, but no tool result was committed. Verify its effects before attempting the operation again.`
      });
    } else if (record.type === 'model.context') {
      const message = projection.byRecordId.get(record.recordId);
      if (message) {
        messages.push(message);
        if (message.role === 'tool' && message.callId !== undefined) {
          const outcome = outcomes.get(JSON.stringify([record.executionId, message.callId]));
          if (outcome) toolOutcomes.set(message, outcome);
        }
      } else lastReprojectedContextRecordId = record.recordId;
    }
    for (const message of messages.slice(messageStart)) {
      if (!options.includeImages) delete message.images;
      else if (options.strictImages && message.images?.length)
        message.images = await readResourceImages(store, sessionId, message.images);
      options.messageSources?.set(message, record);
    }
    const notes = summaries.get(record.recordId);
    if (notes) {
      // Insert at the captured record occurrence, never at the later GC or receipt record.
      // A removed native alias leaves the note at the same logical record boundary.
      const end = messages.length;
      notes.sort((a, b) => a.value.cut.occurrence - b.value.cut.occurrence);
      for (const [index, { record: receipt, value }] of notes.entries()) {
        const at = Math.min(end, messageStart + value.cut.occurrence) + index;
        const message = historicalCompactSummary(value, record);
        messages.splice(at, 0, message);
        options.messageSources?.set(message, receipt);
        if (record.type === 'compact.completed') {
          rolloutBoundaries = rolloutBoundaries.map((boundary) =>
            boundary >= at ? boundary + 1 : boundary
          );
          if (rolloutBaseline >= at) rolloutBaseline++;
        }
      }
    }
  }
  const completedToolCalls = new Set<string>();
  for (const message of messages)
    if (message.role === 'tool' && message.callId !== undefined)
      completedToolCalls.add(message.callId);
  const paired: ModelMessage[] = [];
  let boundaryIndex = 0;
  for (let i = 0; i <= messages.length; i++) {
    while (rolloutBoundaries[boundaryIndex] === i)
      rolloutBoundaries[boundaryIndex++] = paired.length;
    const message = messages[i];
    if (!message) break;
    const callId = message.role === 'tool_call' ? message.callId : providerToolCallId(message);
    if (
      message.role === 'tool_call'
        ? callId !== undefined && completedToolCalls.has(callId)
        : callId === undefined || completedToolCalls.has(callId)
    )
      paired.push(message);
  }
  return {
    workHistory: projection.workHistory,
    toolOutcomes,
    summaryReceipts: projection.checkpoint?.summaryReceipts,
    pendingInputs,
    environmentState,
    lastReprojectedContextRecordId,
    messages: paired,
    rolloutBoundaries: rolloutBoundaries.length ? rolloutBoundaries : [paired.length],
    ignoredImages,
    currentTurnUserIndex
  };
}

/** Locate unresolved admissions using existing record identities, never event input or command text. */
function unresolvedEarlyDispatches(records: readonly SessionRecord[]) {
  const pending = new Map<
    string,
    { record: SessionRecord; callId: string; startedSequence?: number }
  >();
  for (const record of records) {
    if (record.type !== 'tool.early_admitted' && record.type !== 'model.context') continue;
    const payload = record.payload as Record<string, unknown>;
    if (typeof payload.callId !== 'string') continue;
    const key = JSON.stringify([record.executionId, payload.callId]);
    if (record.type === 'tool.early_admitted') pending.set(key, { record, callId: payload.callId });
    else if (payload.role === 'tool') pending.delete(key);
  }
  const unresolved = new Map([...pending].slice(-16));
  if (unresolved.size > 0)
    for (const record of records) {
      if (record.type !== 'tool.started') continue;
      const payload = record.payload as Record<string, unknown>;
      if (
        payload.toolName !== 'run_command' ||
        typeof payload.callId !== 'string' ||
        payload.parentCallId !== undefined
      )
        continue;
      const dispatch = unresolved.get(JSON.stringify([record.executionId, payload.callId]));
      if (dispatch && record.sequence < dispatch.record.sequence)
        dispatch.startedSequence = record.sequence;
    }
  return new Map(
    [...unresolved.values()].map(({ record, callId, startedSequence }) => [
      record.recordId,
      {
        callId: callId.length > 128 ? `${callId.slice(0, 128)}…` : callId,
        admittedSequence: record.sequence,
        startedSequence
      }
    ])
  );
}
