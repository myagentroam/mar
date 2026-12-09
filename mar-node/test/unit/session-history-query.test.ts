import { describe, expect, it, vi } from 'vitest';
import { sessionHistorySearchPageSchema, sessionHistoryWindowSchema } from '@myagentroam/protocol';
import type { NodeConversationItem, NodeConversationTurn } from '../../src/runtime-model.js';
import type { NodeAgentSession } from '../../src/session/contracts.js';
import { SessionHistoryQueryService } from '../../src/service/session-history-query-service.js';

const main = {
  id: 'main',
  workspaceId: 'workspace',
  customTitle: 'Main conversation'
} as NodeAgentSession;
const child = {
  id: 'child',
  parentSessionId: main.id,
  workspaceId: main.workspaceId,
  runnerTitle: 'Child conversation'
} as NodeAgentSession;
const first = { ...main, id: 'first', customTitle: null, runnerTitle: 'First conversation' };
const other = { id: 'foreign', workspaceId: 'other' } as NodeAgentSession;

function turn(
  session: NodeAgentSession,
  index: number,
  text: string,
  kind = 'assistant_message'
): NodeConversationTurn {
  const id = `turn-${index}`;
  return {
    id,
    sessionId: session.id,
    runId: null,
    userItemId: kind === 'user_message' ? `item-${index}` : null,
    status: 'SUCCEEDED',
    model: null,
    effort: null,
    access: null,
    startedAt: index,
    completedAt: index,
    items: [
      {
        id: `item-${index}`,
        sessionId: session.id,
        turnId: id,
        runId: null,
        parentItemId: null,
        sourceSequence: null,
        revision: 1,
        kind,
        status: 'COMPLETED',
        startedAt: index,
        completedAt: index,
        payload:
          kind === 'user_message'
            ? { text, clientMessageId: null, contexts: [], delivery: 'ACCEPTED' }
            : { text, format: 'markdown', model: null }
      } as NodeConversationItem
    ]
  };
}

function service(
  transcripts: Readonly<Record<string, readonly NodeConversationTurn[]>>,
  pageSize = 4
) {
  const read = vi.fn(async (session: NodeAgentSession, { cursor }: { cursor?: string }) => {
    const rows = transcripts[session.id];
    if (!rows) throw new Error('Transcript unavailable');
    const end = cursor === undefined ? rows.length : Number(cursor);
    const start = Math.max(0, end - pageSize);
    return {
      turns: rows.slice(start, end),
      nextCursor: start === 0 ? null : String(start),
      snapshotSequence: 0,
      source: 'native' as const,
      readAt: 0,
      latestVisibleAt: 0
    };
  });
  return { read, query: new SessionHistoryQueryService(read) };
}

describe('Workspace session history queries', () => {
  it('searches literal public text only in Workspace main sessions and reports unread sources', async () => {
    const { query, read } = service({
      main: [
        turn(main, 1, 'Question A+B?', 'user_message'),
        turn(main, 2, 'A+B private reasoning', 'reasoning')
      ],
      first: [turn(first, 3, `${'b'.repeat(100)}a+b Found`)],
      child: [turn(child, 4, 'A+B child-only-match')],
      foreign: [turn(other, 2, 'A+B foreign')]
    });
    const page = await query.search(
      { workspaceId: main.workspaceId, query: 'A+B' },
      {
        sessions: [main, child, first, other, { ...main, id: 'unavailable' }],
        partial: false
      }
    );
    expect(sessionHistorySearchPageSchema.parse(page)).toEqual({
      matches: [
        {
          sessionId: 'first',
          title: 'First conversation',
          segmentId: 'turn-3:segment:0',
          itemId: 'item-3',
          timestamp: 3,
          snippet: { before: `…${'b'.repeat(80)}`, match: 'a+b', after: ' Found' }
        },
        {
          sessionId: 'main',
          title: 'Main conversation',
          segmentId: 'turn-1:segment:0',
          itemId: 'item-1',
          timestamp: 1,
          snippet: { before: 'Question ', match: 'A+B', after: '?' }
        }
      ],
      nextCursor: null,
      partial: true
    });
    expect(read.mock.calls.map(([session]) => session.id)).toEqual([
      'first',
      'main',
      'unavailable'
    ]);
    await expect(
      query.search(
        { workspaceId: main.workspaceId, query: 'child-only-match' },
        { sessions: [main, child], partial: false }
      )
    ).resolves.toEqual({ matches: [], nextCursor: null, partial: false });
  });

  it('resumes within a native page and across scan limits without repeating items', async () => {
    const rows = Array.from({ length: 42 }, (_, index) =>
      turn(main, index, index < 25 ? 'Needle' : 'Not a match')
    );
    const { query } = service({ main: rows }, 24);
    const input = { workspaceId: main.workspaceId, query: 'Needle' };
    const candidates = { sessions: [main], partial: false };
    const first = await query.search(input, candidates);
    expect(first.matches.map(({ itemId }) => itemId)).toEqual(
      Array.from({ length: 20 }, (_, i) => `item-${24 - i}`)
    );
    expect(first.partial).toBe(true);
    await expect(
      query.search({ ...input, query: 'other text', cursor: first.nextCursor! }, candidates)
    ).rejects.toThrow('EVENT_CURSOR_INVALID');
    const second = await query.search({ ...input, cursor: first.nextCursor! }, candidates);
    expect(second.matches.map(({ itemId }) => itemId)).toEqual([
      'item-4',
      'item-3',
      'item-2',
      'item-1',
      'item-0'
    ]);
    expect(second).toMatchObject({ nextCursor: null, partial: false });

    const sparse = service({ main: rows }, 1).query;
    const empty = await sparse.search(input, candidates);
    expect(empty).toMatchObject({ matches: [], partial: true });
    expect(empty.nextCursor).not.toBeNull();
    const continued = await sparse.search({ ...input, cursor: empty.nextCursor! }, candidates);
    expect(continued.matches[0]?.itemId).toBe('item-24');
  });

  it('returns usable matches without claiming complete coverage when the source falls back', async () => {
    const { read } = service({ main: [turn(main, 0, 'Needle')] });
    const query = new SessionHistoryQueryService(async (session, input) => ({
      ...(await read(session, input)),
      incompleteHistory: true
    }));
    const result = await query.search(
      { workspaceId: main.workspaceId, query: 'Needle' },
      { sessions: [main], partial: false }
    );
    expect(result).toMatchObject({ partial: true, nextCursor: null });
    expect(result.matches).toHaveLength(1);
  });

  it('does not treat a native tail reset as the next history page', async () => {
    const { read } = service({ main: [turn(main, 0, 'Needle'), turn(main, 1, 'Needle')] }, 1);
    const query = new SessionHistoryQueryService(async (session, input) => ({
      ...(await read(session, {})),
      ...(input.cursor === undefined ? {} : { cursorReset: true })
    }));
    const page = await query.search(
      { workspaceId: main.workspaceId, query: 'Needle' },
      { sessions: [main], partial: false }
    );
    expect(page.matches.map(({ itemId }) => itemId)).toEqual(['item-1']);
    expect(page).toMatchObject({ nextCursor: null, partial: true });
  });

  it('does not report an expired anchor or the end of history from an incomplete source', async () => {
    const rows = Array.from({ length: 9 }, (_, i) => turn(main, i, 'Needle'));
    const { read } = service({ main: rows }, 8);
    let unavailable = false;
    const query = new SessionHistoryQueryService(async (session, input) => {
      const page = await read(session, input);
      return unavailable && input.cursor !== undefined
        ? { ...page, turns: [], incompleteHistory: true }
        : page;
    });
    const identity = { workspaceId: main.workspaceId, sessionId: main.id };
    const initial = await query.window(main, {
      ...identity,
      segmentId: 'turn-8:segment:0',
      itemId: 'item-8'
    });
    const oldest = { ...identity, segmentId: 'turn-0:segment:0', itemId: 'item-0' };
    unavailable = true;
    // The known anchor still has enough context; only unread boundaries require a retry.
    await expect(
      query.window(main, { ...identity, segmentId: 'turn-8:segment:0', itemId: 'item-8' })
    ).resolves.toEqual(initial);
    await expect(query.window(main, oldest)).rejects.toThrow('SESSION_HISTORY_UNAVAILABLE');
    await expect(
      query.window(main, { ...identity, cursor: initial.beforeCursor! })
    ).rejects.toThrow('SESSION_HISTORY_UNAVAILABLE');
    unavailable = false;
    await expect(query.window(main, oldest)).resolves.toMatchObject({ beforeCursor: null });
    await expect(
      query.window(main, { ...identity, cursor: initial.beforeCursor! })
    ).resolves.toMatchObject({
      beforeCursor: null,
      segments: [{ id: 'turn-0:segment:0' }, { id: 'turn-1:segment:0' }]
    });
  });

  it.each(['NATIVE_TRANSCRIPT_UNAVAILABLE', 'NATIVE_TRANSCRIPT_INCOMPLETE'])(
    'keeps a history window retryable when the source throws %s',
    async (code) => {
      const { read } = service({ main: [turn(main, 0, 'Needle')] });
      const readTurns = vi.fn(read).mockRejectedValueOnce(new Error(code));
      const query = new SessionHistoryQueryService(readTurns);
      const anchor = {
        workspaceId: main.workspaceId,
        sessionId: main.id,
        segmentId: 'turn-0:segment:0',
        itemId: 'item-0'
      };
      await expect(query.window(main, anchor)).rejects.toThrow('SESSION_HISTORY_UNAVAILABLE');
      await expect(query.window(main, anchor)).resolves.toMatchObject({
        segments: [{ id: anchor.segmentId }],
        beforeCursor: null,
        afterCursor: null
      });
    }
  );

  it('returns the short readable page before an unavailable older edge, not an end cursor', async () => {
    const rows = Array.from({ length: 9 }, (_, i) => turn(main, i, 'Needle'));
    const { read } = service({ main: rows }, 4);
    const query = new SessionHistoryQueryService(async (session, input) => ({
      ...(await read(session, input)),
      olderHistoryTruncated: true
    }));
    const identity = { workspaceId: main.workspaceId, sessionId: main.id };
    const initial = await query.window(main, {
      ...identity,
      segmentId: 'turn-8:segment:0',
      itemId: 'item-8'
    });
    const older = await query.window(main, { ...identity, cursor: initial.beforeCursor! });
    expect(older.segments.map(({ id }) => id)).toEqual(['turn-0:segment:0', 'turn-1:segment:0']);
    expect(older.beforeCursor).not.toBeNull();
    expect(older.beforeCursor).not.toBe(initial.beforeCursor);
    await expect(query.window(main, { ...identity, cursor: older.beforeCursor! })).rejects.toThrow(
      'SESSION_HISTORY_UNAVAILABLE'
    );
  });

  it('opens exactly six neighbors per side and continues independently in each direction', async () => {
    const rows = Array.from({ length: 25 }, (_, index) => turn(main, index, `Message ${index}`));
    const { query } = service({ main: rows });
    const identity = { workspaceId: main.workspaceId, sessionId: main.id };
    const ids = (page: Awaited<ReturnType<typeof query.window>>) =>
      page.segments.map((segment) => Number(segment.turnId.slice(5)));
    const initial = await query.window(main, {
      ...identity,
      segmentId: 'turn-12:segment:0',
      itemId: 'item-12'
    });
    expect(sessionHistoryWindowSchema.parse(initial)).toEqual(initial);
    expect(ids(initial)).toEqual(Array.from({ length: 13 }, (_, i) => i + 6));
    const earlier = await query.window(main, { ...identity, cursor: initial.beforeCursor! });
    expect(ids(earlier)).toEqual([3, 4, 5]);
    const later = await query.window(main, { ...identity, cursor: initial.afterCursor! });
    expect(ids(later)).toEqual([19, 20, 21]);
    expect(later.beforeCursor).toBeNull();
    expect(earlier.afterCursor).toBeNull();
    const earliest = await query.window(main, { ...identity, cursor: earlier.beforeCursor! });
    const latest = await query.window(main, { ...identity, cursor: later.afterCursor! });
    expect(ids(earliest)).toEqual([0, 1, 2]);
    expect(ids(latest)).toEqual([22, 23, 24]);
    expect(earliest.beforeCursor).toBeNull();
    expect(latest.afterCursor).toBeNull();
    const edge = await query.window(main, {
      ...identity,
      segmentId: 'turn-0:segment:0',
      itemId: 'item-0'
    });
    expect(ids(edge)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(edge.beforeCursor).toBeNull();
    await expect(
      query.window(main, { ...identity, segmentId: 'turn-12:segment:0', itemId: 'stale' })
    ).rejects.toThrow('SESSION_HISTORY_ANCHOR_NOT_FOUND');
    await expect(
      query.window(other, {
        workspaceId: other.workspaceId,
        sessionId: other.id,
        cursor: initial.afterCursor!
      })
    ).rejects.toThrow('EVENT_CURSOR_INVALID');
  });

  it('advances to the next session at an exact match/page boundary and reports skipped sessions', async () => {
    const rows = Array.from({ length: 20 }, (_, i) => turn(first, i, 'Needle'));
    const { query, read } = service({ first: rows, main: [turn(main, 20, 'Needle')] }, 20);
    const input = { workspaceId: main.workspaceId, query: 'Needle' };
    const candidates = {
      sessions: [main, child, first, { ...main, id: 'unavailable' }],
      partial: false
    };
    const initial = await query.search(input, candidates);
    expect(initial.matches).toHaveLength(20);
    expect(initial.nextCursor).not.toBeNull();
    const second = await query.search({ ...input, cursor: initial.nextCursor! }, candidates);
    expect(second.matches.map(({ sessionId, itemId }) => [sessionId, itemId])).toEqual([
      [main.id, 'item-20']
    ]);
    expect(second).toMatchObject({ nextCursor: null, partial: true });
    expect(read.mock.calls.map(([session]) => session.id)).toEqual([
      'first',
      'main',
      'unavailable'
    ]);
  });
});
