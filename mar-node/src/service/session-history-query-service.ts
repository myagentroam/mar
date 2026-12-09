import type {
  ConversationSegment,
  SessionHistorySearchHit,
  SessionHistorySearchPage,
  SessionHistoryWindow,
  SessionHistoryWindowInput
} from '@myagentroam/protocol';
import { composerVisibleText } from '@myagentroam/protocol';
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
const CONTEXT_SIZE = 6;
const PAGE_SIZE = 3;

const turnCursorSchema = z.string().min(1).max(4096).nullable();
const segmentIdSchema = z.string().min(1).max(256);
const searchCursorSchema = z.object({
  kind: z.literal('search'),
  workspaceId: z.string(),
  query: z.string(),
  sessionId: z.string(),
  turnCursor: turnCursorSchema,
  resumeAfter: z.object({ segmentId: segmentIdSchema, itemId: z.string() }).optional(),
  partial: z.boolean()
});
const windowCursorSchema = z.object({
  kind: z.enum(['older', 'newer']),
  workspaceId: z.string(),
  sessionId: z.string(),
  segmentId: segmentIdSchema,
  turnCursor: turnCursorSchema
});
type WindowPosition = { readonly segment: ConversationSegment; readonly turnCursor: string | null };

class HistoryScanLimit extends Error {
  constructor() {
    super('SESSION_HISTORY_SCAN_LIMIT');
  }
}

/** Stateless history queries over the same canonical Turn and Segment projection as the live pane.
 * Owns scan budgets and cursors, not session discovery, Runner state or a transcript copy.
 */
export class SessionHistoryQueryService {
  constructor(
    private readonly readTurns: (
      session: NodeAgentSession,
      input: { readonly cursor?: string; readonly limit: number }
    ) => Promise<ConversationHistoryPage>
  ) {}

  async search(
    input: {
      readonly workspaceId: string;
      readonly query: string;
      readonly cursor?: string | undefined;
    },
    candidates: { readonly sessions: readonly NodeAgentSession[]; readonly partial: boolean }
  ): Promise<SessionHistorySearchPage> {
    const { workspaceId, query } = input;
    const cursor =
      input.cursor === undefined ? undefined : decode(input.cursor, searchCursorSchema);
    if (cursor && (cursor.workspaceId !== workspaceId || cursor.query !== query))
      throw new Error('EVENT_CURSOR_INVALID');
    // Search uses the catalog's main-session classification without changing direct child reads.
    const sessions = candidates.sessions
      .filter(
        (session) =>
          session.workspaceId === workspaceId &&
          sessionGroup(session) === 'MAIN' &&
          session.id >= (cursor?.sessionId ?? '')
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const matches: SessionHistorySearchHit[] = [];
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
    const deadline = Date.now() + SEARCH_BUDGET_MS;
    let reads = 0;
    let incomplete = candidates.partial || cursor?.partial === true;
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
          partial: incomplete
        })
      });
      const visited = new Set<string | null>();
      do {
        if (
          reads > 0 &&
          (reads >= SEARCH_READ_BUDGET ||
            Date.now() >= deadline ||
            matches.length >= SEARCH_PAGE_SIZE)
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
        const messages = page.segments
          .flatMap((segment) =>
            segment.items.flatMap((item) =>
              item.permissionStop === undefined &&
              (item.kind === 'assistant_message' ||
                (item.kind === 'user_message' &&
                  item.processGroup === undefined &&
                  (item.payload.delivery === 'ACCEPTED' || item.payload.delivery === 'STEERED')))
                ? [{ segmentId: segment.id, item }]
                : []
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
            const text =
              item.kind === 'user_message'
                ? composerVisibleText(item.payload.text)
                : item.payload.text;
            const snippet = matchSnippet(text, pattern);
            if (!snippet) continue;
            matches.push({
              sessionId: session.id,
              title: (session.customTitle ?? session.runnerTitle ?? session.id).slice(0, 256),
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
    const segmentId = cursor?.segmentId ?? input.segmentId;
    const newer: WindowPosition[] = [];
    const older: WindowPosition[] = [];
    const size = cursor === undefined ? CONTEXT_SIZE : PAGE_SIZE;
    let found: WindowPosition | undefined;
    let incomplete = false;
    let truncated = false;
    const visited = new Set<string | null>();
    const deadline = Date.now() + WINDOW_BUDGET_MS;
    let turnCursor = cursor?.kind === 'older' ? cursor.turnCursor : null;
    do {
      const page = await this.page(session, turnCursor, visited, deadline).catch(
        (error: unknown) => {
          // With no usable fallback, the history reader reports an unavailable transcript directly.
          if (
            error instanceof Error &&
            (error.message === 'NATIVE_TRANSCRIPT_UNAVAILABLE' ||
              error.message === 'NATIVE_TRANSCRIPT_INCOMPLETE')
          )
            throw new Error('SESSION_HISTORY_UNAVAILABLE');
          throw error;
        }
      );
      incomplete ||= page.incompleteHistory;
      truncated ||= page.olderHistoryTruncated;
      for (const segment of page.segments.toReversed()) {
        const position = { segment, turnCursor };
        if (found !== undefined) {
          older.push(position);
          if (older.length > size) break;
        } else if (segment.id === segmentId) {
          if (input.itemId !== undefined && !segment.items.some((item) => item.id === input.itemId))
            throw new Error(
              page.incompleteHistory || page.olderHistoryTruncated
                ? 'SESSION_HISTORY_UNAVAILABLE'
                : 'SESSION_HISTORY_ANCHOR_NOT_FOUND'
            );
          found = position;
          if (cursor?.kind === 'newer') break;
        } else if (cursor?.kind !== 'older') {
          // Native pages run newest to oldest; retain only the neighbors nearest the boundary.
          newer.push(position);
          if (newer.length > size + 1) newer.shift();
        }
      }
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
            turnCursor: kind === 'older' ? position.turnCursor : null
          });
    return {
      segments: selected.map(({ segment }) => segment),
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
    deadline: number
  ) {
    if (visited.has(cursor)) throw new Error('EVENT_CURSOR_INVALID');
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new HistoryScanLimit();
    visited.add(cursor);
    const page = await settleWithin(
      this.readTurns(session, {
        ...(cursor === null ? {} : { cursor }),
        limit: TURN_PAGE_SIZE
      }),
      remaining
    );
    if (page === undefined) throw new HistoryScanLimit();
    if (page.cursorReset === true) throw new Error('EVENT_CURSOR_INVALID');
    if (page.nextCursor !== null && visited.has(page.nextCursor))
      throw new Error('EVENT_CURSOR_INVALID');
    return {
      segments: page.turns.flatMap(conversationSegments),
      nextCursor: page.nextCursor,
      incompleteHistory: page.incompleteHistory === true,
      olderHistoryTruncated: page.olderHistoryTruncated === true
    };
  }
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
