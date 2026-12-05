import { ref, shallowRef, type Ref } from 'vue';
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

import type { ConversationTurn, ConversationTurnPage } from '../model/workbench.js';

import {
  latestConversationProjectionIndex,
  mergeConversationProjectionUnits,
  retainConversationRewind,
  syncConversationRunStatus
} from '../util/conversation-segments.js';

const deltaEncoder = new TextEncoder();

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

export function createConversationProjectionState(options: {
  readonly onRecentWindowOverflow: () => void;
  readonly limitHistory: (turns: readonly ConversationTurn[]) => ConversationTurn[];
}) {
  // Projection updates replace immutable windows; deep proxies break history/cache identities.
  const turns = shallowRef<ConversationTurn[]>([]);
  const nextCursor = ref<string | null>(null);
  const projection = createConversationProjectionService({ ...options, turns, nextCursor });
  return {
    turns: turns as Readonly<Ref<readonly ConversationTurn[]>>,
    nextCursor: nextCursor as Readonly<Ref<string | null>>,
    projection
  };
}

/** Owns the projected window, sequence guards and frame-batched deltas. Snapshot reconciliation
 * publishes only its final window; subscription and rendering lifecycles remain with callers.
 */
export function createConversationProjectionService(options: {
  readonly turns: Ref<ConversationTurn[]>;
  readonly nextCursor: Ref<string | null>;
  readonly onRecentWindowOverflow: () => void;
  readonly limitHistory: (turns: readonly ConversationTurn[]) => ConversationTurn[];
  readonly scheduleTextDeltaFlush?: (flush: () => void) => () => void;
}) {
  const liveSequences = new Map<string, number>();
  const itemSequences = new Map<string, number>();
  const snapshotSequences = new Map<string, number>();
  let latestSequence = 0;
  let pendingDeltaBytes = 0;
  const pendingTextDeltas = new Map<
    string,
    {
      readonly runId: string;
      readonly itemId?: string;
      readonly turnId?: string;
      readonly segmentId?: string;
      readonly segmentIndex?: number;
      readonly chunks: Array<{ readonly text: string; readonly sequence: number | undefined }>;
      text: string;
      sequence?: number;
      createdAt: number;
    }
  >();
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

  function installTurns(next: readonly ConversationTurn[]): void {
    if (next.length < options.turns.value.length)
      discardRemovedTurnSequences(options.turns.value, next);
    options.turns.value = [...next];
  }

  function limitTurns(): void {
    const current = options.turns.value;
    const bounded = options.limitHistory(current);
    if (bounded.length < current.length) options.nextCursor.value = null;
    installTurns(bounded);
  }

  function collapseRecentWindow(): boolean {
    if (options.turns.value.length <= CONVERSATION_RECENT_SEGMENT_BUFFER_LIMIT) return false;
    installTurns(
      limitRecentConversationSegments(options.turns.value, CONVERSATION_RECENT_SEGMENT_LIMIT)
    );
    options.nextCursor.value = null;
    return true;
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
    options.turns.value = [...turns];
    options.nextCursor.value = nextCursor;
  }

  function mergeOlderPage(page: ConversationTurnPage): void {
    const current = options.turns.value;
    const known = new Map(current.map((turn, index) => [turn.id, index]));
    const merged: ConversationTurn[] = [];
    let offset = 0;
    let insert: ConversationTurn[] = [];
    // After cursor repair an older page may overlap the loaded prefix. Use its shared
    // Segments as ordering anchors, without replacing their already displayed bodies.
    for (const turn of page.turns) {
      const anchor = known.get(turn.id);
      if (anchor === undefined) insert.push(turn);
      else if (anchor >= offset) {
        merged.push(...current.slice(offset, anchor), ...insert, current[anchor]!);
        offset = anchor + 1;
        insert = [];
      }
    }
    merged.push(...insert, ...current.slice(offset));
    const bounded = options.limitHistory(merged);
    // The cursor cannot skip past Segments the browser could not retain.
    options.nextCursor.value = bounded.length < merged.length ? null : page.nextCursor;
    if (bounded.length < merged.length) discardRemovedTurnSequences(options.turns.value, bounded);
    // An older page covers only newly adopted units, not overlaps or the latest window.
    for (const turn of bounded)
      if (!known.has(turn.id)) recordSnapshot(turn, page.snapshotSequence);
    options.turns.value = bounded;
  }

  function recoverWindow(page: ConversationTurnPage): boolean {
    // Apply accepted text to its current Segment before merging an older snapshot.
    flushPendingTextDeltas();
    const priorTurns = options.turns.value;
    const previous = new Map(priorTurns.map((turn) => [turnKey(turn), turn]));
    if (!page.turns.some((turn) => previous.has(turnKey(turn)))) {
      if (staleSnapshot(page)) return false;
      // The new cursor is relative to this window, not to an unrelated cached prefix.
      if (page.turns.length > 0) {
        replaceWindow(page);
        return true;
      }
    }
    // Even an older snapshot can repair the cursor and fill missing history.
    const incoming = page.turns.map((turn) => {
      const prior = previous.get(turnKey(turn));
      if (prior !== undefined && hasNewerProjection(turn, page.snapshotSequence)) return prior;
      recordSnapshot(turn, page.snapshotSequence);
      return turn;
    });
    const merged = mergeConversationProjectionUnits(priorTurns, incoming);
    const bounded = options.limitHistory(merged);
    if (bounded.length < merged.length) discardRemovedTurnSequences(merged, bounded);
    // The recovery reads the recent window. A delayed initial must not remove newer tail
    // units that it never saw, even if its shared units pass the per-Segment checks.
    if (page.snapshotSequence !== undefined && incoming.length > 0)
      latestSequence = Math.max(latestSequence, page.snapshotSequence);
    // Recovery cannot advance past its own boundary if the budget dropped that Segment.
    options.nextCursor.value =
      bounded.length < merged.length && !bounded.some((turn) => turn.id === incoming[0]?.id)
        ? null
        : page.nextCursor;
    options.turns.value = bounded;
    return true;
  }

  function clearCursor(): void {
    options.nextCursor.value = null;
  }

  function syncRunStatus(runId: string, status: ConversationTurn['status']): void {
    options.turns.value = syncConversationRunStatus(options.turns.value, runId, status);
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
    return latestConversationProjectionIndex(options.turns.value, runId, turnId);
  }

  function coveredBySnapshot(turn: ConversationTurn, sequence?: number): boolean {
    return sequence !== undefined && sequence <= (snapshotSequences.get(turnKey(turn)) ?? -1);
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
          ? options.turns.value.findIndex(
              (turn) =>
                turn.runId === runId &&
                (turnId === undefined || (turn.turnId ?? turn.id) === turnId) &&
                turn.items.some((item) => item.id === event.itemId)
            )
          : -1;
      const index = existing >= 0 ? existing : latestRunProjectionIndex(runId, turnId);
      const turn = options.turns.value[index];
      return turn === undefined || coveredBySnapshot(turn, sequence) ? -1 : index;
    }
    const existing = options.turns.value.findIndex(
      (turn) => turn.id === segmentId && (turn.runId === runId || turn.runId === null)
    );
    if (existing >= 0) {
      const turn = options.turns.value[existing]!;
      if (coveredBySnapshot(turn, sequence)) return -1;
      // Native history may omit runtime identity; the matching live event restores it.
      if (turn.runId === null)
        options.turns.value = options.turns.value.map((turn, index) =>
          index === existing ? { ...turn, runId } : turn
        );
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
    const managedIndex = latestRunProjectionIndex(runId, turnId);
    const previousIndex =
      managedIndex >= 0
        ? managedIndex
        : options.turns.value.findLastIndex(
            (turn) => turn.turnId === turnId && turn.runId === null
          );
    const previous = options.turns.value[previousIndex];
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
    options.turns.value = mergeConversationProjectionUnits(options.turns.value, [
      { ...previous, status: 'SUCCEEDED' },
      created
    ]);
    if (collapseRecentWindow()) options.onRecentWindowOverflow();
    return options.turns.value.findIndex((turn) => turn.id === segmentId && turn.runId === runId);
  }

  function streamingTarget(runId: string, payload: Record<string, unknown>, sequence?: number) {
    const turnIndex = resolveProjection(runId, payload, sequence);
    const turn = options.turns.value[turnIndex];
    if (turn === undefined || completedConversationTurnStatus(turn.status)) return undefined;
    const itemId = typeof payload.itemId === 'string' ? payload.itemId : undefined;
    const current =
      itemId === undefined
        ? undefined
        : turn.items.find((item) => item.id === itemId && item.kind === 'assistant_message');
    if (current !== undefined && completedConversationStatus(current.status)) return undefined;
    if (
      itemId !== undefined &&
      sequence !== undefined &&
      sequence <= (itemSequences.get(itemKey(turn, itemId)) ?? -1)
    )
      return undefined;
    return { turnIndex, turn };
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
    const turn = options.turns.value[turnIndex]!;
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
    const collaboration = kind === 'user_message' && event.processGroup !== undefined;
    const trailingItem = collaboration
      ? undefined
      : turn.items.findLast((item) => item.kind !== 'user_message' || !item.processGroup);
    const items = turn.items.map((item) =>
      item === trailingItem && item.kind === 'assistant_message' && item.status === 'IN_PROGRESS'
        ? { ...item, status: 'COMPLETED', completedAt: eventAt }
        : item
    );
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
    options.turns.value = options.turns.value.map((candidate, index) =>
      index === turnIndex
        ? { ...candidate, items, startedAt: candidate.startedAt ?? item.startedAt }
        : candidate
    );
    if (sequence !== undefined) itemSequences.set(sequenceKey, sequence);
    markLive(turn, sequence);
    limitTurns();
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
    const lastIndex = turn.items.findLastIndex(
      (item) => item.kind !== 'user_message' || !item.processGroup
    );
    const lastItem = turn.items[lastIndex];
    const existingIndex =
      nativeItemId === undefined
        ? lastItem?.kind === 'assistant_message' && lastItem.status === 'IN_PROGRESS'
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
    const items = [...turn.items];
    if (existingIndex < 0) items.push(item);
    else items.splice(existingIndex, 1, item);
    options.turns.value = options.turns.value.map((candidate, index) =>
      index === turnIndex
        ? { ...candidate, items, startedAt: candidate.startedAt ?? item.startedAt }
        : candidate
    );
    if (sequence !== undefined) itemSequences.set(sequenceKey, sequence);
    pendingDeltaBytes += deltaEncoder.encode(text).byteLength;
    if (pendingDeltaBytes >= 64 * 1024) {
      markLive(turn, sequence);
      limitTurns();
      pendingDeltaBytes = 0;
      return true;
    }
    markLive(turn, sequence);
    return true;
  }

  function flushPendingTextDeltas(): void {
    cancelTextDeltaFlush?.();
    cancelTextDeltaFlush = undefined;
    textDeltaFlushScheduled = false;
    drainPendingTextDeltas();
  }

  function drainPendingTextDeltas(): void {
    if (pendingTextDeltas.size === 0) return;
    const pending = [...pendingTextDeltas.values()];
    pendingTextDeltas.clear();
    for (const delta of pending)
      applyTextDelta(delta.runId, delta, delta.sequence, delta.createdAt);
  }

  function discardPendingTextDeltas(): void {
    cancelTextDeltaFlush?.();
    cancelTextDeltaFlush = undefined;
    textDeltaFlushScheduled = false;
    pendingTextDeltas.clear();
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
    const pending = pendingTextDeltas.get(key);
    if (pending !== undefined && sequence !== undefined && sequence <= (pending.sequence ?? -1))
      return false;
    if (pending === undefined) {
      pendingTextDeltas.set(key, {
        runId,
        ...(itemId === undefined ? {} : { itemId }),
        turnId: turn.turnId ?? turn.id,
        ...(turn.segmentIndex === undefined
          ? {}
          : { segmentId: turn.id, segmentIndex: turn.segmentIndex }),
        text,
        chunks: [{ text, sequence }],
        ...(sequence === undefined ? {} : { sequence }),
        createdAt
      });
    } else {
      pending.text += text;
      pending.chunks.push({ text, sequence });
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

  function mergeLatest(page: ConversationTurnPage, scope?: 'segment-update'): boolean {
    flushPendingTextDeltas();
    // A targeted update does not replace the page or cover unrelated Segments in its Run.
    if (scope !== 'segment-update' && staleSnapshot(page)) return false;
    const priorTurns = options.turns.value;
    const previous = new Map(priorTurns.map((turn) => [turn.id, turn]));
    // Standalone updates may reach Segments outside the latest six. Refresh only loaded
    // Segments here: pagination owns insertion of older history and its ordering boundary.
    const pageTurns =
      scope === 'segment-update'
        ? page.turns.filter(
            (turn) =>
              previous.get(turn.id)?.sessionId === turn.sessionId &&
              !coveredBySnapshot(turn, page.snapshotSequence)
          )
        : page.turns;
    if (scope === 'segment-update' && pageTurns.length === 0) return false;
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
      appendsNewTurn && mergedTurns.length > CONVERSATION_RECENT_SEGMENT_BUFFER_LIMIT;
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
    if (overflowed || nextTurns.length < mergedTurns.length) options.nextCursor.value = null;
    // A latest-window cursor cannot reopen history that an older loaded prefix exhausted.
    if (
      !overflowed &&
      options.nextCursor.value === null &&
      page.nextCursor !== null &&
      nextTurns[0]?.id === page.turns[0]?.id
    )
      options.nextCursor.value = page.nextCursor;
    // Compute the bounded projection before publishing. Unchanged confirmations must not
    // invalidate consumers, and observers must never receive an intermediate unbounded window.
    if (changed) options.turns.value = nextTurns;
    if (overflowed) options.onRecentWindowOverflow();
    return changed;
  }

  /** Reconcile the usual latest page against a visible Workspace window, without a history replay. */
  function reconcileInitial(page: ConversationTurnPage): boolean | undefined {
    flushPendingTextDeltas();
    if (staleSnapshot(page)) return false;
    const prior = options.turns.value;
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
    const cursor = pageOwnsBoundary ? page.nextCursor : options.nextCursor.value;
    const changed =
      prior.length !== bounded.length || prior.some((turn, index) => turn !== bounded[index]);
    discardRemovedTurnSequences(prior, bounded);
    for (const turn of incoming) {
      if (!hasNewerProjection(turn, page.snapshotSequence))
        recordSnapshot(turn, page.snapshotSequence);
      markLive(turn, page.snapshotSequence);
    }
    options.nextCursor.value = cursor;
    if (changed) options.turns.value = bounded;
    return changed;
  }

  function replaceRecent(page: ConversationTurnPage): boolean {
    flushPendingTextDeltas();
    if (staleSnapshot(page)) return false;
    replaceWindow(page);
    return true;
  }

  function replaceWindow(page: ConversationTurnPage): void {
    // Reset to the snapshot, then replay only buffered deltas beyond its sequence boundary.
    const pageTurns = page.turns.map(limitConversationSegmentText);
    const pending = [...pendingTextDeltas.values()];
    resetHistory();
    const bounded = options.limitHistory(pageTurns);
    options.turns.value = bounded;
    options.nextCursor.value = bounded.length < pageTurns.length ? null : page.nextCursor;
    latestSequence = page.snapshotSequence ?? 0;
    for (const turn of options.turns.value) {
      recordSnapshot(turn, page.snapshotSequence);
    }
    for (const delta of pending) {
      const boundary = page.snapshotSequence;
      if (boundary === undefined) continue;
      const chunks = delta.chunks.filter(
        (chunk) => chunk.sequence !== undefined && chunk.sequence > boundary
      );
      if (chunks.length === 0) continue;
      applyTextDelta(
        delta.runId,
        { ...delta, text: chunks.map((chunk) => chunk.text).join('') },
        chunks.at(-1)!.sequence,
        delta.createdAt
      );
    }
  }

  function replaceAuthoritative(page: ConversationTurnPage): boolean {
    flushPendingTextDeltas();
    if (staleSnapshot(page)) return false;
    replaceWindow(page);
    return true;
  }

  return {
    resetHistory,
    restore,
    restoreWindow,
    mergeOlderPage,
    recoverWindow,
    clearCursor,
    syncRunStatus,
    clearSession,
    markLive,
    mergeItem,
    mergeTextDelta,
    flushPendingTextDeltas,
    mergeLatest,
    reconcileInitial,
    replaceRecent,
    replaceAuthoritative
  };
}

function validConversationTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function completedConversationStatus(status: string): boolean {
  return ['COMPLETED', 'FAILED', 'DECLINED', 'CANCELLED', 'INTERRUPTED'].includes(status);
}

function completedConversationTurnStatus(status: string): boolean {
  return ['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED', 'LOST'].includes(status);
}
