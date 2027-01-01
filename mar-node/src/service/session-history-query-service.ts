import type {
  ConversationSegment,
  ConversationSegmentPage,
  SessionHistorySearchHit,
  SessionHistorySearchPage,
  SessionHistoryWindow,
  SessionHistoryWindowInput
} from '@myagentroam/protocol';
import { composerVisibleText, type marctlHistoryWindowSchema } from '@myagentroam/protocol';
import { z } from 'zod';
import type { NodeAgentSession } from '../session/contracts.js';
import { sessionGroup } from '../session/session-presentation-service.js';
import {
  settleWithin,
  type ConversationHistoryPage
} from '../session/runner-native-session-parsers.js';
import { conversationSegments } from './conversation-segment-service.js';

const TURN_PAGE_SIZE = 16;
const SEARCH_PAGE_SIZE = 20;
const SEARCH_READ_BUDGET = 16;
const SEARCH_BUDGET_MS = 4_000;
const WINDOW_BUDGET_MS = 20_000;
const NEARBY_WINDOW_BUDGET_MS = 1_000;
const CONTEXT_SIZE = 6;
const PAGE_SIZE = 3;
const MARCTL_MESSAGE_LIMIT = 4000;

const turnCursorSchema = z.string().min(1).max(4096).nullable();
const segmentIdSchema = z.string().min(1).max(256);
const sequenceSchema = z.number().int().positive().optional();
const searchCursorSchema = z.object({
  kind: z.literal('search'),
  workspaceId: z.string(),
  query: z.string(),
  sessionId: z.string(),
  turnCursor: turnCursorSchema,
  resumeAfter: z.object({ segmentId: segmentIdSchema, itemId: z.string() }).optional(),
  hasMatches: z.boolean().optional(),
  partial: z.boolean()
});
const windowCursorSchema = z.object({
  kind: z.enum(['older', 'newer']),
  workspaceId: z.string(),
  sessionId: z.string(),
  segmentId: segmentIdSchema,
  turnCursor: turnCursorSchema,
  persisted: z.boolean().optional(),
  sequence: sequenceSchema
});
const messageRefSchema = z.object({
  sessionId: z.string(),
  recordId: z.string().min(1).max(256),
  sequence: sequenceSchema
});
type WindowPosition = {
  readonly segment: ConversationSegment;
  readonly sequence: number | undefined;
  readonly turnCursor: string | null;
};
type PersistedMessage = {
  readonly recordId: string;
  readonly sequence?: number;
  readonly text: string;
  readonly timestamp: string;
};
type SearchCandidates = {
  readonly sessions: readonly NodeAgentSession[];
  readonly partial: boolean;
};
type PersistedScan = (
  sessions: readonly NodeAgentSession[],
  input: { query: string; signal: AbortSignal },
  accept: (session: NodeAgentSession, message: PersistedMessage) => Promise<void>
) => Promise<boolean>;
type PersistedSeek = (
  session: NodeAgentSession,
  input: { readonly sequence: number; readonly newerTurns: number; readonly signal: AbortSignal }
) => Promise<string | undefined>;

class HistoryScanLimit extends Error {
  constructor() {
    super('SESSION_HISTORY_SCAN_LIMIT');
  }
}

/** Confirms visible text and resolves history windows over the canonical conversation projection.
 * Owns page cursors and the lifetime of issued page reads, not discovery, scan jobs, Runner state
 * or a transcript copy.
 */
export class SessionHistoryQueryService {
  readonly #reads = new Set<Promise<unknown>>();
  #stopped = false;

  constructor(
    private readonly readTurns: (
      session: NodeAgentSession,
      input: { readonly cursor?: string; readonly limit: number; readonly persisted?: boolean }
    ) => Promise<ConversationHistoryPage>,
    private readonly persistedScan?: PersistedScan,
    private readonly persistedSeek?: PersistedSeek
  ) {}

  async stop(): Promise<void> {
    this.#stopped = true;
    await Promise.allSettled(this.#reads);
  }

  async scan(
    input: { workspaceId: string; query: string; signal: AbortSignal; includeChildren?: boolean },
    candidates: SearchCandidates,
    accept: (hit: SessionHistorySearchHit) => Promise<void>
  ): Promise<boolean> {
    if (/[\r\n]/u.test(input.query)) return false;
    input.signal.throwIfAborted();
    const sessions = candidates.sessions
      .filter(
        (session) =>
          session.workspaceId === input.workspaceId &&
          (input.includeChildren || sessionGroup(session) === 'MAIN')
      )
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    const pattern = literalHistoryPattern(input.query);
    const marSessions = sessions.filter(
      (session) => session.runner === 'mar-agent' && session.externalSessionId !== null
    );
    const marPartial = await this.persistedScan?.(marSessions, input, async (session, message) => {
      const hit = persistedHit(session, message, pattern);
      if (hit) await accept(hit);
    });
    // MAR has one source: the committed Store transcript, even while the Session is running.
    // A failed scan never redirects an MAR Session to canonical history pagination.
    const nativeSessions = sessions.filter((session) => session.runner !== 'mar-agent');
    const partial = candidates.partial || marPartial === true;
    input.signal.throwIfAborted();
    let cursor: string | undefined;
    while (nativeSessions.length > 0) {
      const page = await this.search({ ...input, cursor }, { sessions: nativeSessions, partial });
      for (const hit of page.matches) await accept(hit);
      input.signal.throwIfAborted();
      if (page.nextCursor === null) return page.partial;
      cursor = page.nextCursor;
    }
    return partial;
  }

  async search(
    input: {
      readonly workspaceId: string;
      readonly query: string;
      readonly cursor?: string | undefined;
      readonly signal?: AbortSignal;
      readonly includeChildren?: boolean;
    },
    candidates: SearchCandidates
  ): Promise<SessionHistorySearchPage> {
    const { workspaceId, query } = input;
    const cursor =
      input.cursor === undefined ? undefined : decode(input.cursor, searchCursorSchema);
    if (cursor && (cursor.workspaceId !== workspaceId || cursor.query !== query))
      throw new Error('EVENT_CURSOR_INVALID');
    if (/[\r\n]/u.test(query)) return { matches: [], partial: false, nextCursor: null };
    // Search uses the catalog's main-session classification without changing direct child reads.
    const sessions = candidates.sessions
      .filter(
        (session) =>
          session.workspaceId === workspaceId &&
          (input.includeChildren || sessionGroup(session) === 'MAIN') &&
          session.id >= (cursor?.sessionId ?? '')
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const matches: SessionHistorySearchHit[] = [];
    const pattern = literalHistoryPattern(query);
    const deadline = Date.now() + SEARCH_BUDGET_MS;
    const hasPreviousMatches = cursor?.hasMatches === true || cursor?.resumeAfter !== undefined;
    let reads = 0;
    let incomplete =
      candidates.partial ||
      cursor?.partial === true ||
      (cursor !== undefined && sessions[0]?.id !== cursor.sessionId);
    for (const session of sessions) {
      let turnCursor = session.id === cursor?.sessionId ? cursor.turnCursor : null;
      let resumeAfter = session.id === cursor?.sessionId ? cursor.resumeAfter : undefined;
      const continuation = (): SessionHistorySearchPage => ({
        matches,
        partial: true,
        nextCursor: encode({
          kind: 'search',
          workspaceId,
          query,
          sessionId: session.id,
          turnCursor,
          resumeAfter,
          hasMatches: hasPreviousMatches || matches.length > 0,
          partial: incomplete
        })
      });
      const visited = new Set<string | null>();
      do {
        input.signal?.throwIfAborted();
        // Yield the first hits before opening another history page, even after empty slices.
        // Subsequent batches fill normally to avoid an extra round trip for every history page.
        if (
          reads > 0 &&
          (reads >= SEARCH_READ_BUDGET ||
            Date.now() >= deadline ||
            matches.length >= SEARCH_PAGE_SIZE ||
            (!hasPreviousMatches && matches.length > 0))
        )
          return continuation();
        reads++;
        let page: Awaited<ReturnType<SessionHistoryQueryService['page']>>;
        try {
          page = await this.page(session, turnCursor, visited, deadline);
        } catch (error) {
          // If earlier reads consumed the budget, resume this boundary with a fresh budget.
          if (reads > 1 && error instanceof HistoryScanLimit) return continuation();
          incomplete = true;
          break;
        }
        incomplete ||= page.incompleteHistory || page.olderHistoryTruncated;
        const messages = page.entries
          .flatMap(({ segment }) =>
            segment.items.flatMap((item) =>
              isSearchableMessage(item) ? [{ segmentId: segment.id, item }] : []
            )
          )
          .reverse();
        const position =
          resumeAfter === undefined
            ? -1
            : messages.findIndex(
                ({ segmentId, item }) =>
                  segmentId === resumeAfter?.segmentId && item.id === resumeAfter.itemId
              );
        if (resumeAfter !== undefined && position < 0) {
          // A replaced page cannot prove which matches the caller already saw.
          incomplete = true;
        } else {
          for (let index = position + 1; index < messages.length; index++) {
            const { segmentId, item } = messages[index]!;
            const snippet = matchSnippet(searchableMessageText(item), pattern);
            if (!snippet) continue;
            matches.push({
              sessionId: session.id,
              title: historyTitle(session),
              segmentId,
              itemId: item.id,
              timestamp: item.startedAt,
              snippet
            });
            if (matches.length === SEARCH_PAGE_SIZE && index + 1 < messages.length) {
              resumeAfter = { segmentId, itemId: item.id };
              return continuation();
            }
          }
        }
        resumeAfter = undefined;
        turnCursor = page.nextCursor;
      } while (turnCursor !== null);
    }
    return { matches, partial: incomplete, nextCursor: null };
  }

  async window(
    session: NodeAgentSession,
    input: SessionHistoryWindowInput
  ): Promise<SessionHistoryWindow> {
    const cursor =
      input.cursor === undefined ? undefined : decode(input.cursor, windowCursorSchema);
    if (cursor && (cursor.sessionId !== session.id || cursor.workspaceId !== session.workspaceId))
      throw new Error('EVENT_CURSOR_INVALID');
    const reference =
      input.messageRef === undefined ? undefined : decode(input.messageRef, messageRefSchema);
    const persisted = reference !== undefined || cursor?.persisted === true;
    if (
      (reference !== undefined && reference.sessionId !== session.id) ||
      (persisted && session.runner !== 'mar-agent')
    )
      throw new Error('EVENT_CURSOR_INVALID');
    const deadline = Date.now() + WINDOW_BUDGET_MS;
    const sequence =
      reference?.sequence ?? (cursor?.kind === 'newer' ? cursor.sequence : undefined);
    const target = { cursor, reference, persisted, input, deadline };
    const seek = this.persistedSeek;
    if (persisted && sequence !== undefined && seek) {
      // Bound the entire speculative path so it cannot starve the canonical read of time.
      const nearbyDeadline = Math.min(deadline, Date.now() + NEARBY_WINDOW_BUDGET_MS);
      try {
        const newerTurns = (cursor === undefined ? CONTEXT_SIZE : PAGE_SIZE) + 1;
        const start = await this.readWithin(nearbyDeadline, (remaining) =>
          seek(session, {
            sequence,
            newerTurns,
            signal: AbortSignal.timeout(remaining)
          }).catch(() => undefined)
        );
        if (start !== undefined) {
          const nearby = await this.windowFrom(
            session,
            { ...target, deadline: nearbyDeadline },
            start
          );
          if (nearby !== undefined) return nearby;
        }
      } catch (error) {
        if (
          !(error instanceof HistoryScanLimit) &&
          !(
            error instanceof Error &&
            (error.message === 'EVENT_CURSOR_INVALID' ||
              error.message === 'SESSION_HISTORY_UNAVAILABLE')
          )
        )
          throw error;
      }
    }
    return (await this.windowFrom(session, target))!;
  }

  private async windowFrom(
    session: NodeAgentSession,
    {
      cursor,
      reference,
      persisted,
      input,
      deadline
    }: {
      cursor: z.infer<typeof windowCursorSchema> | undefined;
      reference: z.infer<typeof messageRefSchema> | undefined;
      persisted: boolean;
      input: SessionHistoryWindowInput;
      deadline: number;
    },
    nearbyStart?: string
  ): Promise<SessionHistoryWindow | undefined> {
    const segmentId = cursor?.segmentId ?? input.segmentId;
    const newer: WindowPosition[] = [];
    const older: WindowPosition[] = [];
    const size = cursor === undefined ? CONTEXT_SIZE : PAGE_SIZE;
    let found: WindowPosition | undefined;
    let resolvedAnchor: { segmentId: string; itemId: string } | undefined;
    let incomplete = false;
    let truncated = false;
    const visited = new Set<string | null>();
    let turnCursor = nearbyStart ?? (cursor?.kind === 'older' ? cursor.turnCursor : null);
    do {
      const page = await this.page(
        session,
        turnCursor,
        visited,
        deadline,
        persisted,
        reference?.recordId
      ).catch((error: unknown) => {
        // With no usable fallback, the history reader reports an unavailable transcript directly.
        if (
          error instanceof Error &&
          (error.message === 'NATIVE_TRANSCRIPT_UNAVAILABLE' ||
            error.message === 'NATIVE_TRANSCRIPT_INCOMPLETE')
        )
          throw new Error('SESSION_HISTORY_UNAVAILABLE');
        throw error;
      });
      incomplete ||= page.incompleteHistory;
      truncated ||= page.olderHistoryTruncated;
      for (const entry of page.entries.toReversed()) {
        const segment = entry.segment;
        const position = { ...entry, turnCursor };
        if (found !== undefined) {
          older.push(position);
          if (older.length > size) break;
        } else if (segment.id === (reference === undefined ? segmentId : page.anchor?.segmentId)) {
          if (input.itemId !== undefined && !segment.items.some((item) => item.id === input.itemId))
            throw new Error(
              page.incompleteHistory || page.olderHistoryTruncated
                ? 'SESSION_HISTORY_UNAVAILABLE'
                : 'SESSION_HISTORY_ANCHOR_NOT_FOUND'
            );
          found = position;
          resolvedAnchor = page.anchor;
          if (cursor?.kind === 'newer') break;
        } else if (cursor?.kind !== 'older') {
          // Native pages run newest to oldest; retain only the neighbors nearest the boundary.
          newer.push(position);
          if (newer.length > size + 1) newer.shift();
        }
      }
      // A seek hint is useful only if this bounded prefix proves both the exact anchor and a
      // full newer edge. Stale hints never turn a partial prefix into an exhausted window.
      if (
        nearbyStart !== undefined &&
        (incomplete || truncated || found === undefined || newer.length <= size)
      )
        return undefined;
      turnCursor = page.nextCursor;
      if (found !== undefined && (older.length > size || cursor?.kind === 'newer')) break;
    } while (turnCursor !== null);
    // Fallback data cannot certify missing context. A successful but bounded canonical window
    // can open a known anchor and page its available context, without claiming exhaustion.
    if (incomplete && (!found || (cursor?.kind !== 'newer' && older.length <= size)))
      throw new Error('SESSION_HISTORY_UNAVAILABLE');
    if (truncated && (!found || (cursor?.kind === 'older' && older.length === 0)))
      throw new Error('SESSION_HISTORY_UNAVAILABLE');
    if (!found)
      throw new Error(cursor ? 'EVENT_CURSOR_INVALID' : 'SESSION_HISTORY_ANCHOR_NOT_FOUND');
    const selected = [
      ...(cursor?.kind === 'newer' ? [] : older.slice(0, size).reverse()),
      ...(cursor === undefined ? [found] : []),
      ...(cursor?.kind === 'older' ? [] : newer.slice(-size).reverse())
    ];
    const continuation = (kind: 'older' | 'newer', position: WindowPosition | undefined) =>
      position === undefined
        ? null
        : encode({
            kind,
            workspaceId: session.workspaceId,
            sessionId: session.id,
            segmentId: position.segment.id,
            turnCursor: kind === 'older' ? position.turnCursor : null,
            ...(kind === 'newer' ? { sequence: position.sequence } : {}),
            ...(persisted ? { persisted: true } : {})
          });
    return {
      segments: selected.map(({ segment }) => segment),
      ...(resolvedAnchor === undefined ? {} : { anchor: resolvedAnchor }),
      beforeCursor:
        older.length > size || (truncated && cursor?.kind !== 'newer')
          ? continuation('older', selected[0])
          : null,
      afterCursor: newer.length > size ? continuation('newer', selected.at(-1)) : null
    };
  }

  private async page(
    session: NodeAgentSession,
    cursor: string | null,
    visited: Set<string | null>,
    deadline: number,
    persisted = false,
    recordId?: string
  ) {
    if (visited.has(cursor)) throw new Error('EVENT_CURSOR_INVALID');
    visited.add(cursor);
    const page = await this.readWithin(deadline, () =>
      this.readTurns(session, {
        ...(cursor === null ? {} : { cursor }),
        ...(persisted ? { persisted: true } : {}),
        limit: TURN_PAGE_SIZE
      })
    );
    if (page.cursorReset === true) throw new Error('EVENT_CURSOR_INVALID');
    if (page.nextCursor !== null && visited.has(page.nextCursor))
      throw new Error('EVENT_CURSOR_INVALID');
    let anchor: { segmentId: string; itemId: string } | undefined;
    const entries = page.turns.flatMap((turn) => {
      const segments = conversationSegments(turn);
      if (recordId !== undefined) {
        const item = turn.items.find((candidate) => candidate.historyRecordId === recordId);
        const segment =
          item === undefined
            ? undefined
            : segments.find((candidate) => candidate.items.some((entry) => entry.id === item.id));
        if (item !== undefined && segment !== undefined)
          anchor = { segmentId: segment.id, itemId: item.id };
      }
      return segments.map((segment) => ({ segment, sequence: turn.historyStartSequence }));
    });
    return {
      entries,
      anchor,
      nextCursor: page.nextCursor,
      incompleteHistory: page.incompleteHistory === true,
      olderHistoryTruncated: page.olderHistoryTruncated === true
    };
  }

  private async readWithin<T>(
    deadline: number,
    start: (remaining: number) => Promise<T>
  ): Promise<T> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new HistoryScanLimit();
    if (this.#stopped) throw new Error('NODE_STOPPED');
    const read = start(remaining)
      .then((result) => ({ result }))
      .finally(() => this.#reads.delete(read));
    // The budget releases the caller, not an already-issued Runner read or its resources.
    this.#reads.add(read);
    const settled = await settleWithin(read, remaining);
    if (settled === undefined) throw new HistoryScanLimit();
    return settled.result;
  }
}

function historyTitle(session: NodeAgentSession): string {
  return (session.customTitle ?? session.runnerTitle ?? session.id).slice(0, 256);
}

type HistoryItem = ConversationSegment['items'][number];
type SearchableMessage = Extract<HistoryItem, { kind: 'user_message' | 'assistant_message' }>;

function isSearchableMessage(item: HistoryItem): item is SearchableMessage {
  return (
    item.permissionStop === undefined &&
    (item.kind === 'assistant_message' ||
      (item.kind === 'user_message' &&
        (item.payload.delivery === 'ACCEPTED' || item.payload.delivery === 'STEERED')))
  );
}

function searchableMessageText(item: SearchableMessage): string {
  return item.kind === 'user_message' ? composerVisibleText(item.payload.text) : item.payload.text;
}

function literalHistoryPattern(query: string): RegExp {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'iu');
}

/** Reuse the segment cursor; never forward structured items or hidden approval content. */
export function projectPersonalAgentHistoryPage(
  session: NodeAgentSession,
  page: ConversationSegmentPage
) {
  const messages = [];
  let truncated = false;
  // Segment cursors move backwards, so keep the most recent end of a dense page.
  outer: for (const segment of page.segments.toReversed()) {
    if (segment.sessionId !== session.id) throw new Error('NODE_RESPONSE_INVALID');
    for (let i = segment.items.length - 1; i >= 0; i--) {
      const item = segment.items[i]!;
      if (!isSearchableMessage(item)) continue;
      if (messages.length === 20) {
        truncated = true;
        break outer;
      }
      const text = searchableMessageText(item);
      messages.push({
        turnId: segment.turnId,
        kind: item.kind,
        text: marctlMessageExcerpt(text, null),
        truncated: text.length > MARCTL_MESSAGE_LIMIT
      });
    }
  }
  return {
    view: 'history',
    sessionId: session.id,
    workspaceId: session.workspaceId,
    messages: messages.reverse(),
    truncated,
    nextCursor: page.nextCursor,
    pruned: page.pruned,
    deferredOlderHistory: page.deferredOlderHistory
  };
}

/** Resolve only visible messages, using the same ordering and visibility as a history window. */
export function historyCitation(
  session: NodeAgentSession,
  segments: readonly ConversationSegment[],
  selector: number | { segmentId: string; itemId: string },
  query?: string
) {
  let index = 0;
  for (const segment of segments) {
    if (segment.sessionId !== session.id) throw Error('NODE_RESPONSE_INVALID');
    for (const item of segment.items) {
      if (!isSearchableMessage(item)) continue;
      if (
        typeof selector === 'number'
          ? ++index === selector
          : segment.id === selector.segmentId && item.id === selector.itemId
      )
        return {
          title: historyTitle(session),
          ...(query === undefined
            ? {}
            : { queryMatched: literalHistoryPattern(query).test(searchableMessageText(item)) }),
          segmentId: segment.id,
          itemId: item.id,
          timestamp: item.startedAt
        };
    }
  }
  throw Error('SESSION_HISTORY_ANCHOR_NOT_FOUND');
}

/** Share search visibility; do not forward the workbench window's structured payloads to CLI. */
export function projectMarctlHistoryWindow(
  window: SessionHistoryWindow,
  anchor = window.anchor,
  query?: string
): z.infer<typeof marctlHistoryWindowSchema> {
  const messages = window.segments.flatMap(({ id: segmentId, items }) =>
    items.filter(isSearchableMessage).map((item) => ({ segmentId, item }))
  );
  const position =
    anchor === undefined
      ? -1
      : messages.findIndex(
          ({ segmentId, item }) => segmentId === anchor.segmentId && item.id === anchor.itemId
        );
  if (anchor === undefined || position < 0) throw new Error('SESSION_HISTORY_ANCHOR_NOT_FOUND');
  const text = searchableMessageText(messages[position]!.item);
  const match = query === undefined ? null : literalHistoryPattern(query).exec(text);
  const first = Math.max(position - 3, 0);
  return {
    view: 'marctl',
    anchor,
    ...(query === undefined ? {} : { queryMatched: match !== null }),
    messages: messages.slice(first, position + 4).map(({ segmentId, item }, index) => {
      const anchored = first + index === position;
      const body = anchored ? text : searchableMessageText(item);
      return {
        segmentId,
        itemId: item.id,
        kind: item.kind,
        text: marctlMessageExcerpt(body, anchored ? match : null),
        truncated: body.length > MARCTL_MESSAGE_LIMIT
      };
    })
  };
}

function marctlMessageExcerpt(text: string, match: RegExpExecArray | null): string {
  if (match === null) return text.slice(0, MARCTL_MESSAGE_LIMIT);
  // The anchor identifies a message, not an occurrence. Shift only if the prefix misses the match.
  let start =
    match.index + match[0].length <= MARCTL_MESSAGE_LIMIT
      ? 0
      : Math.min(
          match.index - Math.floor((MARCTL_MESSAGE_LIMIT - match[0].length) / 2),
          text.length - MARCTL_MESSAGE_LIMIT
        );
  let end = Math.min(start + MARCTL_MESSAGE_LIMIT, text.length);
  // A focused read can shorten either edge by one code unit without losing the match.
  if (splitsSurrogatePair(text, start)) start++;
  if (splitsSurrogatePair(text, end)) end--;
  return text.slice(start, end);
}

function splitsSurrogatePair(text: string, index: number): boolean {
  return index > 0 && (text.codePointAt(index - 1) ?? 0) > 0xffff;
}

function persistedHit(
  session: NodeAgentSession,
  message: PersistedMessage,
  pattern: RegExp
): SessionHistorySearchHit | undefined {
  const snippet = matchSnippet(message.text, pattern);
  if (!snippet) return undefined;
  const timestamp = Date.parse(message.timestamp);
  return {
    sessionId: session.id,
    title: historyTitle(session),
    messageRef: encode({
      sessionId: session.id,
      recordId: message.recordId,
      sequence: message.sequence
    }),
    timestamp: Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : null,
    snippet
  };
}

function matchSnippet(
  text: string,
  pattern: RegExp
): SessionHistorySearchHit['snippet'] | undefined {
  const hit = pattern.exec(text);
  if (hit === null) return undefined;
  const end = hit.index + hit[0].length;
  let start = Math.max(0, hit.index - 80);
  let stop = Math.min(text.length, end + 80);
  // Keep complete UTF-16 pairs and account for the ellipsis inside the limit.
  if (/[\uDC00-\uDFFF]/.test(text[start] ?? '')) start++;
  if (/[\uDC00-\uDFFF]/.test(text[stop] ?? '')) stop--;
  return {
    before: (start === 0 ? '' : '…') + text.slice(start, hit.index),
    match: hit[0],
    after: text.slice(end, stop) + (stop === text.length ? '' : '…')
  };
}

function encode(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function decode<T>(value: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
  } catch {
    throw new Error('EVENT_CURSOR_INVALID');
  }
}
