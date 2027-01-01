import type {
  AgentSessionKeywordMatch,
  ExecutionResult,
  AgentSessionHistoryEntry
} from '@myagentroam/agent';
import { composerVisibleText, parseComposerTags } from '@myagentroam/protocol';
import type { NodeAgentSession } from '../../session/contracts.js';
import type { NodeConversationItem, NodeConversationTurn } from '../../runtime-model.js';
import {
  MarAgentConversationNormalizer,
  type MarAgentFileProjection,
  type MarAgentGeneratedImageArtifact
} from './conversation-normalizer.js';
import { publicGoalHistoryText } from '../../service/goal-runtime.js';
import { boundedConversationItemId } from '../normalization.js';
import {
  activeConversationItem,
  completedStatusForRun
} from '../../session/runtime/conversation-projection.js';
import { installsBlockedCompaction } from '../../session/runtime/work-process.js';

interface MarAgentHistoryProjectionOptions extends MarAgentFileProjection {
  readonly forkAfterTurnIds?: ReadonlySet<string | null>;
  readonly registerInputImages?: (
    entry: Extract<AgentSessionHistoryEntry, { readonly kind: 'user' }>
  ) => readonly (Record<string, unknown> | undefined)[];
  readonly registerGeneratedImages?: (
    sessionId: string,
    images: readonly MarAgentGeneratedImageArtifact[]
  ) => readonly Record<string, unknown>[];
}

type MarAgentPermissionStop = NonNullable<ExecutionResult['permissionStop']>;
type MarAgentHistoryItem = NodeConversationItem & {
  readonly permissionStop?: MarAgentPermissionStop;
};

type MarAgentHistoryTurn = Omit<NodeConversationTurn, 'items'> & {
  readonly itemsById: Map<string, NodeConversationItem>;
};

/** Search candidates use the same public user text as the canonical MAR history. */
export function projectMarAgentHistoryMatch({
  recordId,
  sequence,
  timestamp,
  kind,
  text
}: AgentSessionKeywordMatch) {
  return {
    recordId,
    sequence,
    timestamp,
    text: kind === 'user' ? composerVisibleText(publicGoalHistoryText(text)) : text
  };
}

/** Both hosts submit an ordered subset of the tagged files to vision. Only bind a
 * position when the earliest and latest possible alignments agree: an oversized
 * same-name file may have been skipped. Unreadable entries still occupy a slot. */
function projectInputImages(
  entry: Extract<AgentSessionHistoryEntry, { kind: 'user' }>,
  text: string,
  register: MarAgentHistoryProjectionOptions['registerInputImages']
) {
  const images = entry.images;
  if (!images?.length) return {};
  const registered = register?.(entry) ?? [];
  const attachments = images.map(
    (image, index) =>
      registered[index] ?? {
        name: image.name,
        mime: image.mimeType,
        byteSize: image.byteSize
      }
  );
  const files = parseComposerTags(text).flatMap((part) =>
    part.kind === 'mar_attachments' ? part.payload.files : []
  );
  if (!files.length) return { attachments };
  const matches = (fileIndex: number, imageIndex: number) => {
    const file = files[fileIndex]!;
    const image = images[imageIndex]!;
    return file.name === image.name && file.mime === image.mimeType;
  };
  const positions: (number | null)[] = [];
  let next = 0;
  for (let i = 0; i < images.length; i++) {
    while (next < files.length && !matches(next, i)) next++;
    if (next === files.length) return { attachments };
    positions.push(next++);
  }
  let last = files.length - 1;
  for (let i = images.length - 1; i >= 0; i--) {
    while (!matches(last, i)) last--;
    if (last !== positions[i] || !registered[i]?.imageRef) positions[i] = null;
    last--;
  }
  return positions.some((index) => index !== null)
    ? { attachments, attachmentFileIndexes: positions }
    : { attachments };
}

/** Folds SDK history for both ordinary and Hosted conversations into one request-local snapshot. */
export function projectMarAgentHistory(
  session: Pick<NodeAgentSession, 'id' | 'modelId' | 'effort' | 'access'>,
  entries: readonly AgentSessionHistoryEntry[],
  options: MarAgentHistoryProjectionOptions = {}
): NodeConversationTurn[] {
  const turns = new Map<string, MarAgentHistoryTurn>();
  const normalizer = new MarAgentConversationNormalizer(options);
  let lastTurnId: string | null = null;
  const ensure = (turnId: string, at: number, sequence: number) => {
    const existing = turns.get(turnId);
    if (existing) return existing;
    const created: MarAgentHistoryTurn = {
      id: turnId,
      historyStartSequence: sequence,
      sessionId: session.id,
      runId: null,
      userItemId: null,
      status: 'INTERRUPTED',
      model: session.modelId,
      effort: session.effort,
      access: session.access,
      rewind: { before: lastTurnId, after: turnId },
      itemsById: new Map(),
      startedAt: at,
      completedAt: null
    };
    turns.set(turnId, created);
    lastTurnId = turnId;
    return created;
  };
  const replace = (turn: MarAgentHistoryTurn, item: NodeConversationItem) => {
    const existing = turn.itemsById.get(item.id);
    // Ordinary updates keep their first position. An installed Compact is a new boundary.
    if (existing !== undefined && installsBlockedCompaction(existing, item))
      turn.itemsById.delete(item.id);
    turn.itemsById.set(
      item.id,
      existing === undefined
        ? item
        : {
            ...existing,
            ...item,
            payload: mergeCompactLifecycleFacts(existing, item),
            startedAt: existing.startedAt
          }
    );
  };
  for (const entry of entries) {
    if (entry.kind === 'user') {
      const at = Date.parse(entry.timestamp);
      const turn = ensure(entry.turnId, at, entry.sequence);
      // SDK mailbox messages are persisted as additional turn.user records in the same Turn.
      // The first input keeps its existing identity; later inputs use their storage sequence.
      const id = marAgentHistoryUserItemId(entry.turnId, entry, turn.userItemId === null);
      const text = publicGoalHistoryText(entry.text);
      replace(
        turn,
        historyItem(
          session,
          turn,
          id,
          'user_message',
          'COMPLETED',
          {
            clientMessageId: entry.clientMessageId ?? null,
            text,
            contexts: [],
            delivery: 'ACCEPTED',
            ...projectInputImages(entry, text, options.registerInputImages)
          },
          at,
          undefined,
          entry.historyRecordId
        )
      );
      if (turn.userItemId === null) turns.set(entry.turnId, { ...turn, userItemId: id });
      continue;
    }
    const event = entry.event;
    if (event.turnId === undefined) continue;
    const at = Date.parse(event.timestamp);
    const turn = ensure(event.turnId, at, entry.sequence);
    if (
      event.type === 'execution.completed' ||
      event.type === 'execution.failed' ||
      event.type === 'execution.cancelled'
    ) {
      const status =
        event.type === 'execution.completed'
          ? event.permissionStop === undefined
            ? 'SUCCEEDED'
            : 'INTERRUPTED'
          : event.type === 'execution.failed'
            ? 'FAILED'
            : 'INTERRUPTED';
      // A partial branch ends with cancellation and cannot inherit active work.
      // A normal completion may still receive retained tool results after this event.
      for (const [id, item] of turn.itemsById) {
        if (
          (event.type === 'execution.cancelled' || item.kind === 'context_compaction') &&
          activeConversationItem(item.status)
        )
          turn.itemsById.set(id, {
            ...item,
            status: completedStatusForRun(status),
            completedAt: at
          });
      }
      turns.set(event.turnId, { ...turn, status, completedAt: at });
      if (event.type !== 'execution.failed') continue;
    }
    for (const projected of normalizer.normalize(event)) {
      const owner = projected.sourceTurnId ? turns.get(projected.sourceTurnId)! : turn;
      const attachments =
        projected.generatedImages === undefined
          ? []
          : (options.registerGeneratedImages?.(event.sessionId, projected.generatedImages) ?? []);
      replace(
        owner,
        historyItem(
          session,
          owner,
          projected.itemId,
          projected.kind,
          projected.status,
          attachments.length === 0 ? projected.payload : { ...projected.payload, attachments },
          at,
          projected.permissionStop,
          entry.historyRecordId
        )
      );
    }
  }
  const result = Array.from(turns.values(), ({ itemsById, ...turn }) => ({
    ...turn,
    items: [...itemsById.values()]
  }));
  // A fork before the first input has no owner yet. Keep it out of rewind targets.
  if (options.forkAfterTurnIds?.has(null)) {
    result.unshift({
      id: 'fork-origin',
      sessionId: session.id,
      runId: null,
      userItemId: null,
      status: 'SUCCEEDED',
      startedAt: null,
      completedAt: null,
      model: null,
      effort: null,
      access: null,
      items: []
    });
  }
  for (const turn of result) {
    if (options.forkAfterTurnIds?.has(turn.id === 'fork-origin' ? null : turn.id)) {
      turn.items.push(
        historyItem(
          session,
          turn,
          boundedConversationItemId('fork', turn.id),
          'fork_boundary',
          'COMPLETED',
          {},
          turn.completedAt ?? turn.startedAt
        )
      );
    }
  }
  return result;
}

export function marAgentHistoryUserItemId(
  turnId: string,
  input: { readonly recordId?: string; readonly sequence: number },
  first: boolean
): string {
  if (input.recordId) return boundedConversationItemId('mar-agent-input', input.recordId);
  return first ? `${turnId}:user` : `${turnId}:user:${input.sequence}`;
}

function mergeCompactLifecycleFacts(
  previous: NodeConversationItem,
  next: NodeConversationItem
): unknown {
  if (previous.kind !== 'context_compaction' || next.kind !== 'context_compaction')
    return next.payload;
  const previousPayload = record(previous.payload);
  const nextPayload = record(next.payload);
  if (previousPayload === undefined || nextPayload === undefined) return next.payload;
  return {
    ...nextPayload,
    ...(nextPayload.trigger === undefined && previousPayload.trigger !== undefined
      ? { trigger: previousPayload.trigger }
      : {}),
    ...(nextPayload.mode === undefined && previousPayload.mode !== undefined
      ? { mode: previousPayload.mode }
      : {}),
    ...(nextPayload.anchorItemId === undefined && previousPayload.anchorItemId !== undefined
      ? { anchorItemId: previousPayload.anchorItemId }
      : {})
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function historyItem(
  session: Pick<NodeAgentSession, 'id'>,
  turn: Pick<NodeConversationTurn, 'id' | 'runId'>,
  id: string,
  kind: string,
  status: string,
  payload: unknown,
  at: number | null,
  permissionStop?: MarAgentPermissionStop,
  historyRecordId?: string
): MarAgentHistoryItem {
  return {
    id,
    sessionId: session.id,
    turnId: turn.id,
    runId: turn.runId,
    parentItemId: null,
    sourceSequence: null,
    revision: 0,
    kind,
    status,
    payload,
    ...(historyRecordId === undefined ? {} : { historyRecordId }),
    ...(permissionStop === undefined ? {} : { permissionStop }),
    startedAt: at,
    completedAt: status === 'IN_PROGRESS' ? null : at
  };
}
