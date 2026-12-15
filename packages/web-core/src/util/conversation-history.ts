import { isTerminalRunStatus } from './run-state.js';
import type { ConversationTurn } from '../model/workbench.js';
import {
  appendToolOutput,
  toolOutputSchema,
  retainExecutionInputTruncation
} from '@myagentroam/protocol';
import { translate } from '../service/locale-preference-service.js';

export const MAX_CONVERSATION_HISTORY_BYTES = 8 * 1024 * 1024;
export const MAX_CONVERSATION_ITEM_TEXT_CHARACTERS = 64 * 1024;
export const CONVERSATION_INITIAL_SEGMENT_LIMIT = 6;
export const CONVERSATION_SEGMENT_PAGE_SIZE = 3;
export const CONVERSATION_RECENT_SEGMENT_LIMIT = 15;
export const CONVERSATION_RECENT_SEGMENT_BUFFER_LIMIT = 30;
export const CONVERSATION_INITIAL_RENDER_CHARACTERS = 48 * 1024;
export const CONVERSATION_INITIAL_RENDER_ITEMS = 40;
export const CONVERSATION_RENDER_BATCH_ITEMS = 8;

export function conversationItemCount(turns: readonly ConversationTurn[]): number {
  return turns.reduce((total, turn) => total + turn.items.length, 0);
}

export function initialConversationRenderItemCount(turns: readonly ConversationTurn[]): number {
  let characters = 0;
  let items = 0;
  for (let turnIndex = turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const turn = turns[turnIndex]!;
    for (let itemIndex = turn.items.length - 1; itemIndex >= 0; itemIndex -= 1) {
      const item = turn.items[itemIndex]!;
      const itemCharacters = JSON.stringify(item.payload ?? null).length;
      if (
        items > 0 &&
        (items >= CONVERSATION_INITIAL_RENDER_ITEMS ||
          characters + itemCharacters > CONVERSATION_INITIAL_RENDER_CHARACTERS)
      )
        return items;
      items += 1;
      characters += itemCharacters;
    }
  }
  return items;
}

export function latestConversationItems(
  turns: readonly ConversationTurn[],
  itemCount: number
): ConversationTurn[] {
  let remaining = Math.max(0, itemCount);
  const result: ConversationTurn[] = [];
  for (let turnIndex = turns.length - 1; turnIndex >= 0 && remaining > 0; turnIndex -= 1) {
    const turn = turns[turnIndex]!;
    const start = Math.max(0, turn.items.length - remaining);
    const items = turn.items.slice(start);
    if (items.length > 0) result.unshift(start === 0 ? turn : { ...turn, items });
    remaining -= items.length;
  }
  return result;
}
const DISPLAY_TEXT_FIELDS = [
  'text',
  'outputPreview',
  'outputSummary',
  'inputSummary',
  'reason'
] as const;
const encoder = new TextEncoder();
const normalizedTurns = new WeakSet<object>();
const serializedByteSizes = new WeakMap<object, number>();

function serializedBytes(value: unknown): number {
  if (typeof value === 'object' && value !== null) {
    const cached = serializedByteSizes.get(value);
    if (cached !== undefined) return cached;
    const size = encoder.encode(JSON.stringify(value)).byteLength;
    serializedByteSizes.set(value, size);
    return size;
  }
  return encoder.encode(JSON.stringify(value)).byteLength;
}

function serializedTurnBytes(turn: ConversationTurn): number {
  const cached = serializedByteSizes.get(turn);
  if (cached !== undefined) return cached;
  // Projection updates replace immutable Items. Reuse their sizes instead of serializing
  // every retained exec output again when only a trailing Item or Segment metadata changes.
  let size = encoder.encode(JSON.stringify({ ...turn, items: [] })).byteLength;
  for (let index = 0; index < turn.items.length; index += 1) {
    size += serializedBytes(turn.items[index]!) + (index > 0 ? 1 : 0);
  }
  serializedByteSizes.set(turn, size);
  return size;
}

export function limitConversationPayloadText(payload: unknown): unknown {
  const value = conversationPayload(payload);
  if (value === undefined) return payload;
  let prefix: string | undefined;
  let limited: Record<string, unknown> | undefined;
  for (const field of DISPLAY_TEXT_FIELDS) {
    const text = value[field];
    if (typeof text !== 'string' || text.length <= MAX_CONVERSATION_ITEM_TEXT_CHARACTERS) continue;
    prefix ??= `${translate('generated.conversationHistory.recordTextStartTruncatedInBrowser')}\n\n`;
    limited ??= { ...value };
    limited[field] =
      `${prefix}${text.slice(prefix.length - MAX_CONVERSATION_ITEM_TEXT_CHARACTERS)}`;
  }
  if (limited === undefined) return payload;
  return { ...limited, truncated: true };
}

/** Bound text fields without removing records such as a work process's start marker. */
export function limitConversationSegmentText(turn: ConversationTurn): ConversationTurn {
  if (normalizedTurns.has(turn)) return turn;
  let changed = false;
  const items = turn.items.map((item) => {
    const payload = limitConversationPayloadText(item.payload);
    if (payload === item.payload) return item;
    changed = true;
    return { ...item, payload };
  });
  const normalized = changed ? { ...turn, items } : turn;
  normalizedTurns.add(normalized);
  return normalized;
}

function compactOversizedTurn(turn: ConversationTurn, maximumBytes: number): ConversationTurn {
  const turnBytes = serializedTurnBytes(turn);
  if (turnBytes <= maximumBytes) return turn;
  const historyMessage = translate(
    'generated.conversationHistory.segmentExceedsBrowserHistoryLimit'
  );
  const warning = {
    id: `${turn.id}:history-truncated`,
    kind: 'warning',
    status: 'COMPLETED',
    payload: { message: historyMessage }
  };
  let items = [...turn.items];
  let truncated = false;
  if (items.length > 1) {
    // Reserve the notice and its separator if the latest record can still fit beside it.
    const warningOverhead = serializedBytes(warning) + 1;
    const suffixBudget =
      serializedTurnBytes({ ...turn, items: items.slice(-1) }) + warningOverhead <= maximumBytes
        ? maximumBytes - warningOverhead
        : maximumBytes;
    let low = 1;
    let high = items.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (serializedTurnBytes({ ...turn, items: items.slice(middle) }) <= suffixBudget)
        high = middle;
      else low = middle + 1;
    }
    items = items.slice(low);
    truncated = true;
  }
  if (serializedTurnBytes({ ...turn, items }) > maximumBytes && items[0] !== undefined) {
    const item = items[0];
    const payload = conversationPayload(item.payload);
    const text = typeof payload?.text === 'string' ? payload.text : undefined;
    items = [
      {
        ...item,
        payload: {
          text:
            text === undefined
              ? historyMessage
              : `${historyMessage}\n\n${text.slice(-Math.max(128, Math.floor(maximumBytes / 8)))}`,
          message: historyMessage,
          truncated: true
        }
      }
    ];
    truncated = true;
  }
  const withWarning = truncated ? [warning, ...items] : items;
  const candidates = [withWarning, items, []];
  for (const candidate of candidates) {
    const compacted = { ...turn, items: candidate } as ConversationTurn;
    if (serializedTurnBytes(compacted) <= maximumBytes) {
      normalizedTurns.add(compacted);
      return compacted;
    }
  }
  const empty = { ...turn, items: [] };
  normalizedTurns.add(empty);
  return empty;
}

/** ConversationTurn input is oldest-first; return a contiguous in-memory window in the same order. */
export function limitConversationHistory(
  turns: readonly ConversationTurn[],
  maximumBytes = MAX_CONVERSATION_HISTORY_BYTES
): ConversationTurn[] {
  const arrayOverhead = serializedBytes([]);
  if (turns.length === 0 || maximumBytes <= arrayOverhead) return [];
  const normalizedTurns = turns.map(limitConversationSegmentText);
  const newest = compactOversizedTurn(normalizedTurns.at(-1)!, maximumBytes - arrayOverhead);
  const newestBytes = serializedTurnBytes(newest);
  if (newestBytes + arrayOverhead > maximumBytes) return [];
  const retained = [newest];
  let used = arrayOverhead + newestBytes;
  for (const turn of normalizedTurns.slice(0, -1).reverse()) {
    const size = serializedTurnBytes(turn) + 1;
    if (used + size > maximumBytes) break;
    retained.push(turn);
    used += size;
  }
  const ordered = retained.reverse();
  return ordered.length === turns.length &&
    newest === normalizedTurns.at(-1) &&
    normalizedTurns.every((turn, index) => turn === turns[index])
    ? [...turns]
    : ordered;
}

/** A cached reading window must fit intact: dropping a turn also invalidates its cursor. */
export function conversationHistoryFits(turns: readonly ConversationTurn[]): boolean {
  let used = 2;
  for (const turn of turns) {
    used += serializedTurnBytes(turn) + 1;
    if (used > MAX_CONVERSATION_HISTORY_BYTES) return false;
  }
  return true;
}

export function limitRecentConversationSegments(
  turns: readonly ConversationTurn[],
  maximum = CONVERSATION_RECENT_SEGMENT_LIMIT
): ConversationTurn[] {
  return turns.length <= maximum ? [...turns] : turns.slice(-maximum);
}

export function conversationPayload(payload: unknown): Record<string, unknown> | undefined {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : undefined;
}

export function latestConversationVisibleAt(turns: readonly ConversationTurn[]): number {
  return Math.max(0, ...turns.map((turn) => Math.max(turn.startedAt ?? 0, turn.completedAt ?? 0)));
}

/** A live message anchor is never a whole-turn or rollback boundary. */
export function conversationRewindTarget(
  turn: ConversationTurn,
  item: ConversationTurn['items'][number]
): { boundary: string | null; position: 'before' | 'afterMessage' | 'afterTurn' } | undefined {
  if (item.status !== 'COMPLETED') return undefined;
  const payload = conversationPayload(item.payload);
  const complete = isTerminalRunStatus(turn.ownerTurnStatus ?? turn.status);
  if (item.kind === 'user_message') {
    if (typeof payload?.rewindBefore === 'string' && (!turn.rewind || !complete))
      return { boundary: payload.rewindBefore, position: 'before' };
    return turn.rewind ? { boundary: turn.rewind.before, position: 'before' } : undefined;
  }
  if (item.kind !== 'assistant_message') return undefined;
  if (complete && turn.rewind) return { boundary: turn.rewind.after, position: 'afterTurn' };
  return typeof payload?.rewindAfter === 'string'
    ? { boundary: payload.rewindAfter, position: 'afterMessage' }
    : undefined;
}

export function conversationRollbackBoundary(turn: ConversationTurn): string | null | undefined {
  return turn.rollbackBoundary ?? turn.rewind?.before;
}

export function conversationTurnHasRunId(turn: ConversationTurn): turn is ConversationTurn & {
  readonly runId: string;
} {
  return typeof turn.runId === 'string' && turn.runId.length > 0;
}

function conversationTurnClientMessageId(turn: ConversationTurn): string | undefined {
  for (const item of turn.items) {
    if (item.kind !== 'user_message') continue;
    const clientMessageId = conversationPayload(item.payload)?.clientMessageId;
    if (typeof clientMessageId === 'string' && clientMessageId.length > 0) return clientMessageId;
  }
  return undefined;
}

/** Only retire browser-created placeholders; Node-owned Turns are never reconciled by content. */
export function reconcileOptimisticConversationTurns(
  turns: readonly ConversationTurn[]
): ConversationTurn[] {
  const acknowledged = new Set(
    turns.flatMap((turn) => {
      const clientMessageId = conversationTurnClientMessageId(turn);
      return clientMessageId !== undefined && turn.id !== clientMessageId ? [clientMessageId] : [];
    })
  );
  return turns.filter((turn) => {
    const clientMessageId = conversationTurnClientMessageId(turn);
    return !(
      turn.runId === null &&
      turn.id === clientMessageId &&
      acknowledged.has(clientMessageId)
    );
  });
}

export function isConversationTurn(value: unknown): value is ConversationTurn {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ConversationTurn).id === 'string' &&
    typeof (value as ConversationTurn).sessionId === 'string' &&
    Array.isArray((value as ConversationTurn).items)
  );
}

export function mergeConversationPayload(
  current: unknown,
  next: unknown,
  append: unknown
): unknown {
  const previous = conversationPayload(current);
  const incoming = conversationPayload(next);
  if (previous === undefined || incoming === undefined) return next;
  const merged: Record<string, unknown> = { ...previous, ...incoming };
  if (
    append === 'sections' &&
    Array.isArray(previous.sections) &&
    Array.isArray(incoming.sections)
  ) {
    const sections = new Map<number, string>();
    for (const section of [...previous.sections, ...incoming.sections]) {
      if (
        typeof section !== 'object' ||
        section === null ||
        typeof (section as Record<string, unknown>).index !== 'number' ||
        !Number.isInteger((section as Record<string, unknown>).index) ||
        ((section as Record<string, unknown>).index as number) < 0 ||
        typeof (section as Record<string, unknown>).text !== 'string'
      )
        continue;
      const { index, text } = section as { index: number; text: string };
      const combined = `${sections.get(index) ?? ''}${text}`;
      sections.set(index, combined.length <= 10_000 ? combined : `${combined.slice(0, 9_999)}…`);
    }
    merged.sections = [...sections]
      .sort(([left], [right]) => left - right)
      .map(([index, text]) => ({ index, text }));
  }
  if (
    (append === 'outputPreview' || append === 'outputSummary') &&
    typeof previous[append] === 'string' &&
    typeof incoming[append] === 'string'
  )
    merged[append] = `${previous[append]}${incoming[append]}`;
  if (append === 'output' && typeof incoming.output === 'object' && incoming.output !== null) {
    if (Array.isArray((incoming.output as Record<string, unknown>).blocks)) {
      const prior =
        previous.output === undefined ? undefined : toolOutputSchema.parse(previous.output);
      merged.output = appendToolOutput(prior, toolOutputSchema.parse(incoming.output));
      if (incoming.toolPresentation !== undefined)
        merged.toolPresentation = retainExecutionInputTruncation(
          previous.toolPresentation,
          incoming.toolPresentation
        );
      return merged;
    }
    const prior =
      typeof previous.output === 'object' && previous.output !== null
        ? (previous.output as Record<string, unknown>)
        : {};
    const update = incoming.output as Record<string, unknown>;
    if (typeof update.text === 'string') {
      const text = `${typeof prior.text === 'string' ? prior.text : ''}${update.text}`;
      merged.output = {
        text: boundedOutputTail(text),
        truncated: prior.truncated === true || update.truncated === true || text.length > 10_000
      };
      if (typeof incoming.outputPreview === 'string') {
        const combined = `${typeof previous.outputPreview === 'string' ? previous.outputPreview : ''}${incoming.outputPreview}`;
        merged.outputPreview = boundedOutputTail(combined);
      }
    }
  }
  return merged;
}

function boundedOutputTail(text: string): string {
  if (text.length <= 10_000) return text;
  const tail = text.slice(-10_000);
  return /^[\uDC00-\uDFFF]/u.test(tail) ? tail.slice(1) : tail;
}

export function isOptimisticSteerItem(item: ConversationTurn['items'][number]): boolean {
  return item.kind === 'user_message' && item.id.includes(':steer:');
}

export function restoreLocalSteers(
  snapshotItems: readonly ConversationTurn['items'][number][],
  previousItems: readonly ConversationTurn['items'][number][],
  localSteers: readonly ConversationTurn['items'][number][]
): ConversationTurn['items'] {
  let restored = [...snapshotItems];
  for (const steer of localSteers) {
    const clientMessageId = conversationPayload(steer.payload)?.clientMessageId;
    restored = restored.filter(
      (item) =>
        item.id !== steer.id &&
        !(
          item.kind === 'user_message' &&
          clientMessageId !== undefined &&
          conversationPayload(item.payload)?.clientMessageId === clientMessageId
        )
    );
    const priorIndex = previousItems.findIndex((item) => item.id === steer.id);
    const nextKnown = previousItems
      .slice(priorIndex + 1)
      .find((item) => restored.some((candidate) => candidate.id === item.id));
    if (nextKnown !== undefined) {
      restored.splice(
        restored.findIndex((item) => item.id === nextKnown.id),
        0,
        steer
      );
      continue;
    }
    const previousKnown = previousItems
      .slice(0, priorIndex)
      .findLast((item) => restored.some((candidate) => candidate.id === item.id));
    if (previousKnown !== undefined) {
      restored.splice(restored.findIndex((item) => item.id === previousKnown.id) + 1, 0, steer);
      continue;
    }
    const firstFollowup = restored.findIndex(
      (item) =>
        item.kind === 'command_execution' || item.kind === 'tool_call' || item.kind === 'plan'
    );
    restored.splice(firstFollowup < 0 ? restored.length : firstFollowup, 0, steer);
  }
  return restored;
}
