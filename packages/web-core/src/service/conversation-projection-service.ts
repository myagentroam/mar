import { computed, shallowRef, toRaw } from 'vue';
import { conversationProcessGroupSchema } from '@myagentroam/protocol';
import {
  CONVERSATION_RECENT_SEGMENT_BUFFER_LIMIT,
  CONVERSATION_RECENT_SEGMENT_LIMIT,
  conversationPayload,
  reconcileOptimisticConversationTurns,
  isOptimisticSteerItem,
  limitConversationPayloadText,
  limitRecentConversationSegments,
  limitConversationSegmentText,
  mergeConversationPayload,
  restoreLocalSteers
} from '../util/conversation-history.js';

import type {
  ConversationItem,
  ConversationTurn,
  ConversationTurnPage
} from '../model/workbench.js';

import {
  latestConversationProjectionIndex,
  mergeConversationProjectionUnits,
  retainConversationRewind,
  syncConversationRunStatus
} from '../util/conversation-segments.js';

import { isTerminalRunStatus } from '../util/run-state.js';

const deltaEncoder = new TextEncoder();

// Only a live delta owns an append boundary. Keep it off serialized history and snapshots,
// keyed by immutable payload because display grouping can copy the enclosing Item.
const liveAppends = new WeakMap<object, { readonly text: string; readonly at: number }>();

export function liveReplyAppend(item: ConversationItem) {
  if (item.status !== 'IN_PROGRESS') return;
  const payload = conversationPayload(item.payload);
  return payload && liveAppends.get(toRaw(payload));
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function activeReply(item: ConversationItem | undefined): boolean {
  return (
    item?.kind === 'assistant_message' &&
    (item.status === 'IN_PROGRESS' || item.status === 'PENDING')
  );
}

// Steer, collaboration and Compact can arrive while the same reply is still streaming.
function affectsStreamingReply({ kind }: { kind: string }): boolean {
  return kind !== 'context_compaction' && kind !== 'user_message';
}

/** Compare immutable JSON projections without serializing unrelated history or large text. */
function sameProjectionValue(previous: unknown, next: unknown): boolean {
  if (previous === next) return true;
  if (Array.isArray(previous))
    return (
      Array.isArray(next) &&
      previous.length === next.length &&
      previous.every((value, index) => sameProjectionValue(value, next[index]))
    );
  if (!record(previous) || !record(next)) return false;
  // Optional fields explicitly set to undefined are absent from the wire representation.
  const keys = Object.keys(previous).filter((key) => previous[key] !== undefined);
  const nextKeys = Object.keys(next).filter((key) => next[key] !== undefined);
  return (
    keys.length === nextKeys.length &&
    keys.every((key) => Object.hasOwn(next, key) && sameProjectionValue(previous[key], next[key]))
  );
}

export interface ConversationWindow {
  readonly turns: readonly ConversationTurn[];
  readonly nextCursor: string | null;
}

export type ConversationSnapshotMode = 'initial' | 'refresh' | 'reset';
export type ConversationSnapshotResult = { readonly accepted: boolean; readonly changed: boolean };
type RetainedCursorRecovery =
  | { readonly outcome: 'exhausted' }
  | {
      readonly outcome: 'retry';
      readonly cursor: string;
      readonly isCurrent: () => boolean;
      readonly applyPage: (page: ConversationTurnPage) => void;
    };
export type ConversationCursorRecovery = RetainedCursorRecovery | { readonly outcome: 'stale' };

export function createConversationProjectionState(options: {
  readonly onRecentWindowOverflow: () => void;
  readonly limitHistory: (turns: readonly ConversationTurn[]) => ConversationTurn[];
  readonly scheduleTextDeltaFlush?: (flush: () => void) => () => void;
}) {
  // Projection updates replace immutable windows; deep proxies break history/cache identities.
  const window = shallowRef<ConversationWindow>({ turns: [], nextCursor: null });
  const projection = createConversationProjectionService({
    ...options,
    currentWindow: () => window.value,
    publishWindow: (next) => (window.value = next)
  });
  return {
    turns: computed<readonly ConversationTurn[]>(() => window.value.turns),
    nextCursor: computed(() => window.value.nextCursor),
    projection
  };
}

/** Owns the projected window, sequence guards and frame-batched deltas. Snapshot reconciliation
 * publishes only its final window; subscription and rendering lifecycles remain with callers.
 */
export function createConversationProjectionService(options: {
  readonly currentWindow: () => ConversationWindow;
  readonly publishWindow: (window: ConversationWindow) => void;
  readonly onRecentWindowOverflow: () => void;
  readonly limitHistory: (turns: readonly ConversationTurn[]) => ConversationTurn[];
  readonly scheduleTextDeltaFlush?: (flush: () => void) => () => void;
}) {
  let stagedWindow: ConversationWindow | undefined;
  const currentWindow = () => stagedWindow ?? options.currentWindow();
  const turns = () => currentWindow().turns;
  const cursor = () => currentWindow().nextCursor;
  let onCommit: ((window: ConversationWindow) => void) | undefined;
  function publish(next: readonly ConversationTurn[], nextCursor = cursor(), cache = true): void {
    const previous = currentWindow();
    if (next === previous.turns && nextCursor === previous.nextCursor) return;
    const window = { turns: next, nextCursor };
    if (stagedWindow !== undefined) {
      stagedWindow = window;
      return;
    }
    // Cache the same immutable window. Restore is a read, not a write to the cache.
    if (cache) onCommit?.(window);
    options.publishWindow(window);
  }
  // Publish related text, status and boundary changes as one observable window update.
  function commitWindow<T>(apply: () => T): T {
    stagedWindow = options.currentWindow();
    try {
      const result = apply();
      const window = stagedWindow;
      stagedWindow = undefined;
      publish(window.turns, window.nextCursor);
      return result;
    } finally {
      stagedWindow = undefined;
    }
  }

  const liveSequences = new Map<string, number>();
  const itemSequences = new Map<string, number>();
  const snapshotSequences = new Map<string, number>();
  let latestSequence = 0;
  let pendingDeltaBytes = 0;
  // Only coalesce adjacent fragments. Grouping A, B, A by ID would move a late A before B.
  const pendingTextDeltas: Array<{
    readonly key: string;
    readonly runId: string;
    readonly itemId?: string;
    readonly turnId?: string;
    readonly segmentId?: string;
    readonly segmentIndex?: number;
    text: string;
    sequence?: number;
    createdAt: number;
  }> = [];
  let cancelTextDeltaFlush: (() => void) | undefined;
  let textDeltaFlushScheduled = false;

  const scheduleTextDeltaFlush =
    options.scheduleTextDeltaFlush ??
    ((flush: () => void) => {
      if (typeof requestAnimationFrame === 'function') {
        const frame = requestAnimationFrame(flush);
        return () => cancelAnimationFrame(frame);
      }
      queueMicrotask(flush);
      return () => undefined;
    });

  const turnKey = (turn: Pick<ConversationTurn, 'sessionId' | 'id'>) =>
    `${turn.sessionId}:${turn.id}`;
  const itemKey = (turn: Pick<ConversationTurn, 'sessionId' | 'id'>, itemId: string) =>
    `${turnKey(turn)}:${itemId}`;

  function discardRemovedTurnSequences(
    previous: readonly ConversationTurn[],
    next: readonly ConversationTurn[]
  ): void {
    const retained = new Set(next.map(turnKey));
    for (const turn of previous) {
      const key = turnKey(turn);
      if (retained.has(key)) continue;
      liveSequences.delete(key);
      snapshotSequences.delete(key);
      const itemPrefix = `${key}:`;
      for (const item of itemSequences.keys())
        if (item.startsWith(itemPrefix)) itemSequences.delete(item);
    }
  }

  function publishBounded(next: ConversationTurn[]): void {
    const bounded = options.limitHistory(next);
    if (bounded.length < next.length) discardRemovedTurnSequences(next, bounded);
    publish(bounded, bounded.length < next.length ? null : cursor());
  }

  function resetHistory(): void {
    discardPendingTextDeltas();
    itemSequences.clear();
    liveSequences.clear();
    snapshotSequences.clear();
    pendingDeltaBytes = 0;
    latestSequence = 0;
  }

  function restore(_turns: readonly ConversationTurn[]): void {
    resetHistory();
  }

  function restoreWindow(turns: readonly ConversationTurn[], nextCursor: string | null): void {
    resetHistory();
    publish(turns, nextCursor, false);
  }

  function mergeOlderPage(page: ConversationTurnPage, recoveryBoundary?: string): void {
    const prior = turns();
    let merged: readonly ConversationTurn[];
    if (recoveryBoundary !== undefined) {
      const boundaryIndex = prior.findIndex((turn) => turn.id === recoveryBoundary);
      // An initial snapshot can replace an interior boundary without changing the visible head.
      // Even an empty retry must still prove its boundary before clearing the visible cursor.
      if (boundaryIndex < 0) return;
      if (page.turns.length === 0) merged = prior;
      else {
        const known = new Map(prior.slice(0, boundaryIndex).map((turn) => [turn.id, turn]));
        const suffix = prior.slice(boundaryIndex);
        const suffixIds = new Set(suffix.map((turn) => turn.id));
        // A repaired cursor reads the contiguous prefix of its own (possibly interior) boundary.
        // Reuse shared bodies, but don't splice in cached gaps from the invalid paging chain.
        merged = [
          ...page.turns
            .filter((turn) => !suffixIds.has(turn.id))
            .map((turn) => known.get(turn.id) ?? turn),
          ...suffix
        ];
      }
    } else merged = insertOlderPage(prior, page.turns);
    publishOlderPage(page, merged, recoveryBoundary === undefined);
  }

  function publishOlderPage(
    page: ConversationTurnPage,
    merged: readonly ConversationTurn[],
    retainCursor: boolean
  ): void {
    const prior = turns();
    const bounded = options.limitHistory(merged);
    discardRemovedTurnSequences(prior, bounded);
    // An older page covers only newly adopted units, not overlaps or the latest window.
    const priorIds = new Set(prior.map((turn) => turn.id));
    for (const turn of bounded)
      if (!priorIds.has(turn.id)) recordSnapshot(turn, page.snapshotSequence);
    const head = bounded[0]?.id;
    const nextCursor =
      head === page.turns[0]?.id || page.nextCursor === null
        ? page.nextCursor
        : bounded.length === merged.length && retainCursor && head === prior[0]?.id
          ? cursor()
          : null;
    publish(bounded, nextCursor);
  }

  // An unversioned read can fill gaps up to its last shared Turn, but cannot
  // replace live bodies or establish the order of two independent tails.
  function repairRecentCursor(page: ConversationTurnPage): void {
    const prior = turns();
    const retained = new Map(prior.map((turn, index) => [turnKey(turn), index]));
    const first = page.turns.find((turn) => retained.has(turnKey(turn)));
    if (!first) return;
    const last = page.turns.findLastIndex((turn) => retained.has(turnKey(turn)));
    const suffix = prior.slice(retained.get(turnKey(first))!);
    publishOlderPage(page, insertOlderPage(suffix, page.turns.slice(0, last + 1)), false);
  }

  function insertOlderPage(
    current: readonly ConversationTurn[],
    incoming: readonly ConversationTurn[]
  ): ConversationTurn[] {
    const known = new Map(current.map((turn, index) => [turn.id, index]));
    const merged: ConversationTurn[] = [];
    let offset = 0;
    let insert: ConversationTurn[] = [];
    // Use shared Segments as ordering anchors without replacing their displayed bodies.
    for (const turn of incoming) {
      const anchor = known.get(turn.id);
      if (anchor === undefined) insert.push(turn);
      else if (anchor >= offset) {
        merged.push(...current.slice(offset, anchor), ...insert, current[anchor]!);
        offset = anchor + 1;
        insert = [];
      }
    }
    merged.push(...insert, ...current.slice(offset));
    return merged;
  }

  function recoverWindow(page: ConversationTurnPage): ConversationCursorRecovery {
    return commitWindow(() => reconcileRecovery(page));
  }

  function reconcileRecovery(page: ConversationTurnPage): ConversationCursorRecovery {
    // Apply accepted text to its current Segment before merging an older snapshot.
    flushPendingTextDeltas();
    const priorTurns = turns();
    const previous = new Map(priorTurns.map((turn) => [turnKey(turn), turn]));
    if (!page.turns.some((turn) => previous.has(turnKey(turn)))) {
      if (staleSnapshot(page)) return { outcome: 'stale' };
      // The new cursor is relative to this window, not to an unrelated cached prefix.
      if (page.turns.length > 0) {
        replaceWindow(page);
        return recoveredCursor(page, turns());
      }
    }
    // Even an older snapshot can repair the cursor and fill missing history.
    const incoming = page.turns.map((turn) => {
      const prior = previous.get(turnKey(turn));
      if (prior === undefined) return turn;
      if (hasNewerProjection(turn, page.snapshotSequence)) return prior;
      const next = retainConversationRewind(prior, turn);
      return sameProjectionValue(prior, next) ? prior : next;
    });
    const merged = mergeConversationProjectionUnits(priorTurns, incoming);
    const bounded = options.limitHistory(merged);
    if (bounded.length < merged.length) discardRemovedTurnSequences(merged, bounded);
    // The recovery reads the recent window. A delayed initial must not remove newer tail
    // units that it never saw, even if its shared units pass the per-Segment checks.
    if (incoming.length > 0) recordRecentSnapshot(page, bounded);
    const recovery = recoveredCursor(page, bounded);
    // Only a retained Segment can anchor the retry. An interior boundary belongs to the
    // retry, not the visible head; preserve that head's cursor until the retry commits.
    const nextCursor =
      recovery.outcome !== 'retry'
        ? null
        : bounded[0]?.id === page.turns[0]?.id
          ? recovery.cursor
          : bounded[0]?.id === priorTurns[0]?.id
            ? cursor()
            : null;
    publish(bounded, nextCursor);
    return recovery;
  }

  function recoveredCursor(
    page: ConversationTurnPage,
    retained: readonly ConversationTurn[]
  ): RetainedCursorRecovery {
    const beforeSegmentId = page.turns[0]?.id;
    if (page.nextCursor === null || beforeSegmentId === undefined) return { outcome: 'exhausted' };
    const boundaryIndex = retained.findIndex((turn) => turn.id === beforeSegmentId);
    if (boundaryIndex < 0) return { outcome: 'exhausted' };
    // A retry replaces the prefix before its boundary. Bind that exact order, not the
    // entire window or the bodies, so unrelated streaming updates do not cancel paging.
    const prefix = retained.slice(0, boundaryIndex + 1).map((turn) => turn.id);
    return {
      outcome: 'retry',
      cursor: page.nextCursor,
      isCurrent: () => {
        const current = turns();
        return prefix.every((id, index) => id === current[index]?.id);
      },
      applyPage: (olderPage) => mergeOlderPage(olderPage, beforeSegmentId)
    };
  }

  // Segment streams own their Item lifecycle. A Run frame updates only the latest Segment.
  function syncRunStatus(runId: string, status: ConversationTurn['status']): void {
    commitWindow(() => {
      if (isTerminalRunStatus(status)) flushPendingTextDeltas();
      const prior = turns();
      const next = syncConversationRunStatus(prior, runId, status);
      if (next.some((turn, index) => turn !== prior[index])) publish(next);
    });
  }

  /** Full-Turn streams can start with an Item rather than a Segment. Admit the exact owner
   * and its first change in one window commit; payload merging stays common to both formats. */
  function applyTurnEvent(
    target: {
      sessionId: string;
      turnId: string;
      runId: string;
      sequence: number;
      createdAt: number;
    },
    change:
      { status: string } | { item: Record<string, unknown> } | { delta: Record<string, unknown> },
    activeRunId?: string
  ): boolean {
    const { sessionId, turnId, runId, sequence, createdAt } = target;
    if (sequence < latestSequence) return false;
    return commitWindow(() => {
      const turn = turns().findLast((entry) => entry.id === turnId);
      if (!turn) {
        const initial: ConversationTurn = {
          id: turnId,
          sessionId,
          runId,
          status: 'RUNNING',
          items: [],
          startedAt: createdAt,
          completedAt: null
        };
        if (!mergeLiveSegments([initial], sequence, false)) return false;
      } else {
        if (
          turn.sessionId !== sessionId ||
          turn.segmentIndex !== undefined ||
          (turn.runId !== null && turn.runId !== runId) ||
          coveredBySnapshot(turn, sequence)
        )
          return false;
        if (turn.runId === null && !('status' in change)) {
          if (turn.completedAt !== null || runId !== activeRunId) return false;
          updateTurnStatus(target, 'RUNNING');
        }
      }
      if ('status' in change) return updateTurnStatus(target, change.status);
      if ('item' in change)
        return mergeItem(runId, { ...change.item, turnId }, sequence, createdAt);
      return mergeTextDelta(runId, { ...change.delta, turnId }, sequence, createdAt);
    });
  }

  function updateTurnStatus(
    target: { turnId: string; runId: string; sequence: number; createdAt: number },
    status: ConversationTurn['status']
  ): boolean {
    // Drain already admitted text before closing the Turn, even if the final Item was lost.
    flushPendingTextDeltas();
    const { runId, turnId, sequence, createdAt } = target;
    const prior = turns();
    const turn = prior.findLast((entry) => entry.id === turnId);
    if (
      !turn ||
      hasNewerProjection(turn, sequence) ||
      (turn.completedAt != null && isTerminalRunStatus(turn.status))
    )
      return false;
    const terminal = isTerminalRunStatus(status);
    const updated: ConversationTurn = {
      ...turn,
      runId,
      status,
      completedAt: terminal ? createdAt : null,
      items: terminal
        ? turn.items.map((item) =>
            activeReply(item) ? { ...item, status: 'COMPLETED', completedAt: createdAt } : item
          )
        : turn.items
    };
    markLive(turn, sequence);
    if (!sameProjectionValue(turn, updated))
      publish(prior.map((entry) => (entry === turn ? updated : entry)));
    return true;
  }

  function clearSession(sessionId: string): void {
    flushPendingTextDeltas();
    const prefix = `${sessionId}:`;
    for (const key of liveSequences.keys()) if (key.startsWith(prefix)) liveSequences.delete(key);
    for (const key of itemSequences.keys()) if (key.startsWith(prefix)) itemSequences.delete(key);
    for (const key of snapshotSequences.keys())
      if (key.startsWith(prefix)) snapshotSequences.delete(key);
  }

  function markLive(turn: ConversationTurn, sequence?: number): void {
    if (sequence === undefined) return;
    latestSequence = Math.max(latestSequence, sequence);
    const key = turnKey(turn);
    liveSequences.set(key, Math.max(liveSequences.get(key) ?? 0, sequence));
  }

  function latestRunProjectionIndex(runId: string, turnId?: string): number {
    return latestConversationProjectionIndex(turns(), runId, turnId);
  }

  function coveredBySnapshot(turn: ConversationTurn, sequence?: number): boolean {
    return sequence !== undefined && sequence <= (snapshotSequences.get(turnKey(turn)) ?? -1);
  }

  // Replay can update loaded Segments, but only a newer live event can extend the window.
  function canInsertLiveSegment(sequence: number | undefined): boolean {
    return sequence === undefined || sequence > latestSequence;
  }

  /** One identity resolver for full Items and streaming deltas. */
  function resolveProjection(
    runId: string,
    event: Record<string, unknown>,
    sequence?: number
  ): number {
    const segmentId = typeof event.segmentId === 'string' ? event.segmentId : undefined;
    const turnId = typeof event.turnId === 'string' ? event.turnId : undefined;
    if (segmentId === undefined) {
      const existing =
        typeof event.itemId === 'string'
          ? turns().findIndex(
              (turn) =>
                turn.runId === runId &&
                (turnId === undefined || (turn.turnId ?? turn.id) === turnId) &&
                turn.items.some((item) => item.id === event.itemId)
            )
          : -1;
      const index = existing >= 0 ? existing : latestRunProjectionIndex(runId, turnId);
      const turn = turns()[index];
      return turn === undefined || coveredBySnapshot(turn, sequence) ? -1 : index;
    }
    const existing = turns().findIndex(
      (turn) => turn.id === segmentId && (turn.runId === runId || turn.runId === null)
    );
    if (existing >= 0) {
      const turn = turns()[existing]!;
      if (coveredBySnapshot(turn, sequence)) return -1;
      // Native history may omit runtime identity; the matching live event restores it.
      if (turn.runId === null)
        publish(turns().map((turn, index) => (index === existing ? { ...turn, runId } : turn)));
      return existing;
    }
    if (
      turnId === undefined ||
      typeof event.segmentIndex !== 'number' ||
      !Number.isInteger(event.segmentIndex) ||
      event.segmentIndex < 0
    )
      return -1;
    // Apply queued text before closing its Segment; frame batching must not change event order.
    flushPendingTextDeltas();
    if (!canInsertLiveSegment(sequence)) return -1;
    const managedIndex = latestRunProjectionIndex(runId, turnId);
    const previousIndex =
      managedIndex >= 0
        ? managedIndex
        : turns().findLastIndex((turn) => turn.turnId === turnId && turn.runId === null);
    const previous = turns()[previousIndex];
    if (previous === undefined) return -1;
    const segmentIndex = event.segmentIndex;
    // Missing older units are outside this window, not new live Segments.
    if (segmentIndex <= (previous.segmentIndex ?? -1)) return -1;
    const created: ConversationTurn = {
      ...previous,
      id: segmentId,
      turnId,
      runId,
      segmentIndex,
      items: [],
      startedAt: null,
      completedAt: null
    };
    const merged = mergeConversationProjectionUnits(turns(), [
      { ...previous, status: 'SUCCEEDED' },
      created
    ]);
    if (merged.length > CONVERSATION_RECENT_SEGMENT_BUFFER_LIMIT) {
      const bounded = limitRecentConversationSegments(merged, CONVERSATION_RECENT_SEGMENT_LIMIT);
      discardRemovedTurnSequences(merged, bounded);
      publish(bounded, null);
      options.onRecentWindowOverflow();
    } else publish(merged);
    return turns().findIndex((turn) => turn.id === segmentId && turn.runId === runId);
  }

  // A steer starts a new display Segment, but the live reply still belongs to the
  // preceding one. Never cross a gap, Turn or Run to infer that relationship.
  function precedingReplySegment(index: number): ConversationTurn | undefined {
    const current = turns()[index];
    const prior = turns()[index - 1];
    if (
      !current ||
      prior?.segmentIndex === undefined ||
      current.segmentIndex !== prior.segmentIndex + 1 ||
      prior.sessionId !== current.sessionId ||
      prior.turnId !== current.turnId ||
      prior.runId !== current.runId ||
      current.items.some(affectsStreamingReply)
    )
      return undefined;
    return prior;
  }

  function streamingTarget(runId: string, payload: Record<string, unknown>, sequence?: number) {
    const turnIndex = resolveProjection(runId, payload, sequence);
    const turn = turns()[turnIndex];
    if (turn === undefined) return undefined;
    const itemId = typeof payload.itemId === 'string' ? payload.itemId : undefined;
    const current =
      itemId === undefined
        ? undefined
        : turn.items.find((item) => item.id === itemId && item.kind === 'assistant_message');
    if (isTerminalRunStatus(turn.status)) {
      const next = turns()[turnIndex + 1];
      if (
        turn.status !== 'SUCCEEDED' ||
        !activeReply(current) ||
        !next ||
        isTerminalRunStatus(next.status) ||
        precedingReplySegment(turnIndex + 1) !== turn ||
        !next.items.some((item) => item.kind === 'user_message')
      )
        return undefined;
    }
    if (current !== undefined && completedConversationStatus(current.status)) return undefined;
    if (
      itemId !== undefined &&
      sequence !== undefined &&
      sequence <= (itemSequences.get(itemKey(turn, itemId)) ?? -1)
    )
      return undefined;
    return { turnIndex, turn };
  }

  // The first observation of a reply may be an Item or just its first delta.
  function prepareItemUpdate(
    turnIndex: number,
    boundary: boolean,
    eventAt: number,
    sequence?: number
  ) {
    const turn = turns()[turnIndex]!;
    const previous = boundary ? precedingReplySegment(turnIndex) : undefined;
    const owner = previous ?? turn;
    const trailingIndex = boundary ? owner.items.findLastIndex(affectsStreamingReply) : -1;
    const trailingItem = owner.items[trailingIndex];
    const items = [...turn.items];
    const next = [...turns()];
    if (trailingItem && activeReply(trailingItem)) {
      const updated = previous ? [...previous.items] : items;
      updated[trailingIndex] = {
        ...trailingItem,
        status: 'COMPLETED',
        completedAt: eventAt
      };
      if (previous) {
        next[turnIndex - 1] = { ...previous, items: updated };
        markLive(previous, sequence);
      }
    }
    return { next, items };
  }

  function mergeItem(
    runId: string,
    input: unknown,
    sequence?: number,
    createdAt = Date.now()
  ): boolean {
    flushPendingTextDeltas();
    const event = conversationPayload(input);
    if (event === undefined) return false;
    const { itemId, kind, status } = event;
    if (typeof itemId !== 'string' || typeof kind !== 'string' || typeof status !== 'string')
      return false;
    const turnIndex = resolveProjection(runId, event, sequence);
    if (turnIndex < 0) return false;
    const turn = turns()[turnIndex]!;
    const existingIndex = turn.items.findIndex((item) => item.id === itemId);
    const current = existingIndex < 0 ? undefined : turn.items[existingIndex];
    const sequenceKey = itemKey(turn, itemId);
    if (
      sequence !== undefined &&
      sequence <= (itemSequences.get(sequenceKey) ?? Number.NEGATIVE_INFINITY)
    )
      return false;
    if (
      current !== undefined &&
      completedConversationStatus(current.status) &&
      !completedConversationStatus(status)
    )
      return false;
    const eventAt = validConversationTime(createdAt) ? createdAt : Date.now();
    // A final body updates its own reply; non-text events still delimit streaming segments.
    const boundary =
      affectsStreamingReply({ kind }) && (kind !== 'assistant_message' || current === undefined);
    const { next, items } = prepareItemUpdate(turnIndex, boundary, eventAt, sequence);
    const itemStartedAt = validConversationTime(event.startedAt)
      ? event.startedAt
      : (current?.startedAt ?? eventAt);
    const itemCompletedAt =
      event.completedAt === null
        ? null
        : validConversationTime(event.completedAt)
          ? event.completedAt
          : completedConversationStatus(status)
            ? (current?.completedAt ?? eventAt)
            : (current?.completedAt ?? null);
    const item = {
      id: itemId,
      kind,
      status,
      ...(event.processGroup === undefined
        ? {}
        : { processGroup: conversationProcessGroupSchema.parse(event.processGroup) }),
      ...(typeof event.parentItemId === 'string' ? { parentItemId: event.parentItemId } : {}),
      startedAt: itemStartedAt,
      completedAt: itemCompletedAt,
      payload: limitConversationPayloadText(
        event.merge === true && current !== undefined
          ? mergeConversationPayload(current.payload, event.payload, event.append)
          : event.payload
      )
    };
    if (existingIndex < 0) items.push(item);
    else items.splice(existingIndex, 1, item);
    next[turnIndex] = { ...turn, items, startedAt: turn.startedAt ?? item.startedAt };
    if (sequence !== undefined) itemSequences.set(sequenceKey, sequence);
    markLive(turn, sequence);
    publishBounded(next);
    return true;
  }

  function applyTextDelta(
    runId: string,
    input: unknown,
    sequence?: number,
    createdAt = Date.now()
  ): boolean {
    const payload = conversationPayload(input);
    const text = payload?.text;
    if (typeof text !== 'string' || text.length === 0) return false;
    if (payload === undefined) return false;
    const target = streamingTarget(runId, payload, sequence);
    if (target === undefined) return false;
    const { turnIndex, turn } = target;
    const nativeItemId = typeof payload?.itemId === 'string' ? payload.itemId : undefined;
    const lastIndex = turn.items.findLastIndex(affectsStreamingReply);
    const lastItem = turn.items[lastIndex];
    const existingIndex =
      nativeItemId === undefined
        ? activeReply(lastItem)
          ? lastIndex
          : -1
        : turn.items.findIndex(
            (item) => item.id === nativeItemId && item.kind === 'assistant_message'
          );
    const itemId =
      existingIndex >= 0
        ? turn.items[existingIndex]!.id
        : (nativeItemId ?? `${runId}:assistant:${sequence ?? 'live'}`);
    const current = existingIndex < 0 ? undefined : turn.items[existingIndex];
    const sequenceKey = itemKey(turn, itemId);
    if (
      sequence !== undefined &&
      sequence <= (itemSequences.get(sequenceKey) ?? Number.NEGATIVE_INFINITY)
    )
      return false;
    const currentPayload = conversationPayload(current?.payload);
    const combinedText = `${typeof currentPayload?.text === 'string' ? currentPayload.text : ''}${text}`;
    const item = {
      id: itemId,
      kind: 'assistant_message',
      status: 'IN_PROGRESS',
      startedAt: current?.startedAt ?? (validConversationTime(createdAt) ? createdAt : Date.now()),
      completedAt: null,
      payload: {
        ...(currentPayload ?? {}),
        ...(limitConversationPayloadText({ text: combinedText }) as Record<string, unknown>),
        format: 'markdown',
        model: null
      }
    };
    const { next, items } = prepareItemUpdate(
      turnIndex,
      existingIndex < 0,
      item.startedAt,
      sequence
    );
    if (existingIndex < 0) items.push(item);
    else items[existingIndex] = item;
    next[turnIndex] = { ...turn, items, startedAt: turn.startedAt ?? item.startedAt };
    if (sequence !== undefined) itemSequences.set(sequenceKey, sequence);
    liveAppends.set(item.payload, { text, at: performance.now() });
    pendingDeltaBytes += deltaEncoder.encode(text).byteLength;
    markLive(turn, sequence);
    if (pendingDeltaBytes >= 64 * 1024) {
      pendingDeltaBytes = 0;
      publishBounded(next);
    } else publish(next);
    return true;
  }

  function flushPendingTextDeltas(): void {
    cancelTextDeltaFlush?.();
    cancelTextDeltaFlush = undefined;
    textDeltaFlushScheduled = false;
    drainPendingTextDeltas();
  }

  function drainPendingTextDeltas(): void {
    const pending = pendingTextDeltas.splice(0);
    for (const delta of pending)
      applyTextDelta(delta.runId, delta, delta.sequence, delta.createdAt);
  }

  function discardPendingTextDeltas(): void {
    cancelTextDeltaFlush?.();
    cancelTextDeltaFlush = undefined;
    textDeltaFlushScheduled = false;
    pendingTextDeltas.length = 0;
  }

  function mergeTextDelta(
    runId: string,
    input: unknown,
    sequence?: number,
    createdAt = Date.now()
  ): boolean {
    const payload = conversationPayload(input);
    const text = payload?.text;
    if (typeof text !== 'string' || text.length === 0) return false;
    const itemId =
      payload !== undefined && typeof payload.itemId === 'string' ? payload.itemId : undefined;
    if (payload === undefined) return false;
    const target = streamingTarget(runId, payload, sequence);
    if (target === undefined) return false;
    const turn = target.turn;
    const key = `${runId}\u0000${turn.id}\u0000${itemId ?? ''}`;
    const last = pendingTextDeltas.at(-1);
    const pending = last?.key === key ? last : undefined;
    if (pending !== undefined && sequence !== undefined && sequence <= (pending.sequence ?? -1))
      return false;
    if (pending === undefined) {
      pendingTextDeltas.push({
        key,
        runId,
        ...(itemId === undefined ? {} : { itemId }),
        turnId: turn.turnId ?? turn.id,
        ...(turn.segmentIndex === undefined
          ? {}
          : { segmentId: turn.id, segmentIndex: turn.segmentIndex }),
        text,
        ...(sequence === undefined ? {} : { sequence }),
        createdAt
      });
    } else {
      pending.text += text;
      if (sequence !== undefined) pending.sequence = sequence;
    }
    if (!textDeltaFlushScheduled) {
      textDeltaFlushScheduled = true;
      const cancel = scheduleTextDeltaFlush(() => {
        textDeltaFlushScheduled = false;
        cancelTextDeltaFlush = undefined;
        drainPendingTextDeltas();
      });
      if (textDeltaFlushScheduled) cancelTextDeltaFlush = cancel;
      else cancel();
    }
    return true;
  }

  function recordSnapshot(turn: ConversationTurn, sequence: number | undefined): void {
    if (sequence === undefined) return;
    // Only this Segment is covered, even when the same Run owns units outside the page.
    const key = turnKey(turn);
    snapshotSequences.set(key, Math.max(snapshotSequences.get(key) ?? 0, sequence));
  }

  function staleSnapshot(page: ConversationTurnPage): boolean {
    return page.snapshotSequence !== undefined && page.snapshotSequence < latestSequence;
  }

  function hasNewerProjection(
    turn: ConversationTurn,
    snapshotSequence: number | undefined
  ): boolean {
    const key = turnKey(turn);
    return (
      snapshotSequence !== undefined &&
      Math.max(liveSequences.get(key) ?? -1, snapshotSequences.get(key) ?? -1) > snapshotSequence
    );
  }

  function mergeLatest(
    page: ConversationTurnPage,
    scope?: 'segment-update' | 'snapshot' | 'live'
  ): boolean {
    flushPendingTextDeltas();
    // A live event at or below the window watermark can patch uncovered loaded
    // Segments, but cannot insert history. A read at the same watermark can still
    // bring new native history or metadata, so snapshot admission stays strict <.
    if (scope === 'live' && !canInsertLiveSegment(page.snapshotSequence)) scope = 'segment-update';
    // A targeted update does not replace the page or cover unrelated Segments in its Run.
    if (scope !== 'segment-update' && staleSnapshot(page)) return false;
    const priorTurns = turns();
    const previous = new Map(priorTurns.map((turn) => [turn.id, turn]));
    // Paging owns insertion of older history. It can also cover a Segment at a
    // higher sequence than the recent window, so check coverage even on live appends.
    const live = scope === 'segment-update' || scope === 'live';
    const pageTurns = live
      ? page.turns.filter(
          (turn) =>
            (scope !== 'segment-update' || previous.get(turn.id)?.sessionId === turn.sessionId) &&
            !coveredBySnapshot(turn, page.snapshotSequence)
        )
      : page.turns;
    if (pageTurns.length === 0) return false;
    const incoming = pageTurns.map(limitConversationSegmentText);
    const mergedIncoming = incoming.map((turn) => {
      const previousTurn = previous.get(turn.id);
      if (previousTurn !== undefined && hasNewerProjection(turn, page.snapshotSequence))
        return previousTurn;
      // Unsegmented runtime merges can install a Hosted Turn immediately before applying
      // an Item from that same event. They mark progress but do not cover the Item.
      if (turn.segmentIndex !== undefined) recordSnapshot(turn, page.snapshotSequence);
      markLive(turn, page.snapshotSequence);
      if (previousTurn === undefined) return turn;
      const localSteers = previousTurn.items.filter(isOptimisticSteerItem);
      return localSteers.length === 0
        ? turn
        : { ...turn, items: restoreLocalSteers(turn.items, previousTurn.items, localSteers) };
    });
    const mergedTurns = reconcileOptimisticConversationTurns(
      mergeConversationProjectionUnits(priorTurns, mergedIncoming)
    );
    // Filling an older prefix is not a live append and must not collapse loaded history.
    const previousTail = priorTurns.at(-1)?.id;
    const previousTailIndex = mergedTurns.findIndex((turn) => turn.id === previousTail);
    const appendsNewTurn = mergedTurns
      .slice(previousTailIndex + 1)
      .some((turn) => !previous.has(turn.id));
    const overflowed =
      scope !== 'snapshot' &&
      appendsNewTurn &&
      mergedTurns.length > CONVERSATION_RECENT_SEGMENT_BUFFER_LIMIT;
    const nextTurns = options
      .limitHistory(
        overflowed
          ? limitRecentConversationSegments(mergedTurns, CONVERSATION_RECENT_SEGMENT_LIMIT)
          : mergedTurns
      )
      .map((turn) => {
        const prior = previous.get(turn.id);
        return prior !== undefined && sameProjectionValue(prior, turn) ? prior : turn;
      });
    const changed =
      priorTurns.length !== nextTurns.length ||
      priorTurns.some((turn, index) => turn !== nextTurns[index]);
    if (nextTurns.length < mergedTurns.length) discardRemovedTurnSequences(mergedTurns, nextTurns);
    const head = nextTurns[0]?.id;
    let nextCursor = overflowed || head !== priorTurns[0]?.id ? null : cursor();
    // A partial page supplies a cursor only when it also supplies the first retained Segment.
    if (
      !overflowed &&
      scope !== 'segment-update' &&
      scope !== 'live' &&
      head !== undefined &&
      head === page.turns[0]?.id &&
      (scope === 'snapshot' ? head !== priorTurns[0]?.id || cursor() !== null : nextCursor === null)
    )
      nextCursor = page.nextCursor;
    // Compute the bounded projection before publishing. Unchanged confirmations must not
    // invalidate consumers, and observers must never receive an intermediate unbounded window.
    publish(changed ? nextTurns : priorTurns, nextCursor);
    if (overflowed) options.onRecentWindowOverflow();
    return changed;
  }

  /** Reconcile the usual latest page against a visible Workspace window, without a history replay. */
  function reconcileInitial(page: ConversationTurnPage): boolean | undefined {
    flushPendingTextDeltas();
    const prior = turns();
    const incomingIds = new Set(
      page.turns.filter((turn) => turn.segmentIndex !== undefined).map(turnKey)
    );
    const firstShared = prior.findIndex(
      (turn) => turn.segmentIndex !== undefined && incomingIds.has(turnKey(turn))
    );
    if (firstShared < 0) return undefined;
    const previous = new Map(prior.map((turn) => [turnKey(turn), turn]));
    const incoming = page.turns.map((turn) => {
      const old = previous.get(turnKey(turn));
      if (old === undefined) return limitConversationSegmentText(turn);
      // A cursor repair may have fetched this Segment while the initial Watch was pending.
      if (hasNewerProjection(old, page.snapshotSequence)) return old;
      const normalized = limitConversationSegmentText(retainConversationRewind(old, turn));
      const steers = old.items.filter(isOptimisticSteerItem);
      const next =
        steers.length === 0
          ? normalized
          : { ...normalized, items: restoreLocalSteers(normalized.items, old.items, steers) };
      return sameProjectionValue(old, next) ? old : next;
    });
    // A shared Segment anchors the cached prefix. The new page owns the tail, including
    // insertions in the middle and removal of cached Segments no longer in that range.
    const merged = reconcileOptimisticConversationTurns([
      ...prior.slice(0, firstShared),
      ...incoming
    ]);
    const bounded = options.limitHistory(merged);
    if (bounded[0]?.id !== merged[0]?.id) return undefined;
    const pageOwnsBoundary = bounded[0]?.id === page.turns[0]?.id;
    if (!pageOwnsBoundary && bounded[0]?.id !== prior[0]?.id) return undefined;
    // Keep the cached cursor only for a prefix outside the authoritative page.
    const nextCursor = pageOwnsBoundary ? page.nextCursor : cursor();
    const changed =
      prior.length !== bounded.length || prior.some((turn, index) => turn !== bounded[index]);
    discardRemovedTurnSequences(prior, bounded);
    recordRecentSnapshot(page, bounded);
    publish(changed ? bounded : prior, nextCursor);
    return changed;
  }

  function recordRecentSnapshot(
    page: ConversationTurnPage,
    retained: readonly ConversationTurn[]
  ): void {
    if (page.snapshotSequence === undefined) return;
    latestSequence = Math.max(latestSequence, page.snapshotSequence);
    const covered = new Set(page.turns.map(turnKey));
    for (const turn of retained)
      if (covered.has(turnKey(turn)) && !hasNewerProjection(turn, page.snapshotSequence))
        recordSnapshot(turn, page.snapshotSequence);
  }

  function replaceWindow(page: ConversationTurnPage): boolean {
    const bounded = options.limitHistory(page.turns.map(limitConversationSegmentText));
    const previous = turns();
    const nextCursor = bounded.length < page.turns.length ? null : page.nextCursor;
    resetHistory();
    recordRecentSnapshot(page, bounded);
    const changed =
      previous.length !== bounded.length ||
      previous.some((turn, index) => !sameProjectionValue(turn, bounded[index]));
    publish(changed ? bounded : previous, nextCursor);
    return changed;
  }

  /** One admission decision; a bounded update is not an authoritative tail replacement. */
  function applySnapshot(
    page: ConversationTurnPage,
    mode: ConversationSnapshotMode | 'recent'
  ): ConversationSnapshotResult {
    return commitWindow(() => {
      if (mode === 'reset') return { accepted: true, changed: replaceWindow(page) };
      // Frame batching affects rendering, not snapshot admission. Flush into the staged
      // window before testing staleness so a recent read cannot delete a live delta's target.
      flushPendingTextDeltas();
      if (staleSnapshot(page)) return { accepted: false, changed: false };
      if (mode === 'refresh' || (mode === 'initial' && page.deferredOlderHistory === true)) {
        const changed = mergeLatest(page, 'snapshot');
        recordRecentSnapshot(page, turns());
        return { accepted: true, changed };
      }
      const changed = mode === 'initial' ? reconcileInitial(page) : undefined;
      return { accepted: true, changed: changed ?? replaceWindow(page) };
    });
  }

  // Other conversation surfaces deliberately use authoritative replacement rather than reconciliation.
  function replaceAuthoritative(page: ConversationTurnPage): boolean {
    return applySnapshot(page, 'recent').accepted;
  }

  function mergeLiveSegments(
    segments: ConversationTurn[],
    sequence: number,
    targeted: boolean
  ): boolean {
    return mergeLatest(
      { turns: segments, nextCursor: null, snapshotSequence: sequence },
      targeted ? 'segment-update' : 'live'
    );
  }

  return {
    onWindowCommit: (listener: (window: ConversationWindow) => void) => (onCommit = listener),
    resetHistory,
    restore,
    restoreWindow,
    mergeOlderPage: (page: ConversationTurnPage) => mergeOlderPage(page),
    repairRecentCursor,
    recoverWindow,
    syncRunStatus,
    applyTurnEvent,
    clearSession,
    markLive,
    mergeItem,
    mergeTextDelta,
    flushPendingTextDeltas,
    mergeLatest,
    mergeLiveSegments,
    reconcileInitial,
    replaceRecent: replaceAuthoritative,
    replaceAuthoritative,
    applySnapshot
  };
}

function validConversationTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function completedConversationStatus(status: string): boolean {
  return ['COMPLETED', 'FAILED', 'DECLINED', 'CANCELLED', 'INTERRUPTED'].includes(status);
}
