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
  it('opens and pages newer from a nearby persisted boundary without revisiting the tail', async () => {
    const mar = { ...main, runner: 'mar-agent' } as const;
    const rows = Array.from({ length: 120 }, (_, index) => {
      const entry = turn(mar, index, `Message ${index}`);
      return {
        ...entry,
        historyStartSequence: index + 1,
        items: [{ ...entry.items[0]!, historyRecordId: `record-${index}` }]
      };
    });
    const { read } = service({ main: rows }, 16);
    const nearby = vi.fn(
      async (
        _session: NodeAgentSession,
        { sequence, newerTurns }: { sequence: number; newerTurns: number }
      ) => String(sequence + newerTurns)
    );
    const query = new SessionHistoryQueryService(read, undefined, nearby);
    const input = { workspaceId: mar.workspaceId, sessionId: mar.id };
    const messageRef = Buffer.from(
      JSON.stringify({
        sessionId: mar.id,
        recordId: 'record-3',
        sequence: 4
      })
    ).toString('base64url');
    const initial = await query.window(mar, { ...input, messageRef });
    expect(initial.anchor).toEqual({ segmentId: 'turn-3:segment:0', itemId: 'item-3' });
    expect(initial.segments.map(({ turnId }) => turnId)).toEqual(
      rows.slice(0, 10).map(({ id }) => id)
    );
    expect(read).toHaveBeenCalledExactlyOnceWith(mar, { cursor: '11', limit: 16, persisted: true });
    read.mockClear();
    const newer = await query.window(mar, { ...input, cursor: initial.afterCursor! });
    expect(newer.segments.map(({ turnId }) => turnId)).toEqual(['turn-10', 'turn-11', 'turn-12']);
    expect(read).toHaveBeenCalledExactlyOnceWith(mar, { cursor: '14', limit: 16, persisted: true });
    expect(nearby).toHaveBeenCalledTimes(2);
  });

  it('retries canonical paging when a persisted hint cannot prove the anchor or newer edge', async () => {
    const mar = { ...main, runner: 'mar-agent' } as const;
    const rows = Array.from({ length: 46 }, (_, index) => {
      const entry = turn(mar, index, `Message ${index}`);
      return { ...entry, items: [{ ...entry.items[0]!, historyRecordId: `record-${index}` }] };
    });
    const { read, query: baseline } = service({ main: rows }, 16);
    const identity = { workspaceId: mar.workspaceId, sessionId: mar.id };
    const ref = (recordId: string, sequence?: number) => ({
      ...identity,
      messageRef: Buffer.from(JSON.stringify({ sessionId: mar.id, recordId, sequence })).toString(
        'base64url'
      )
    });
    const expected = await baseline.window(mar, ref('record-4'));
    const seek = vi.fn<() => Promise<string | undefined>>();
    const query = new SessionHistoryQueryService(
      async (session, input) => {
        const page = await read(session, input);
        if (input.cursor === '40') return { ...page, cursorReset: true };
        if (input.cursor === '13') return { ...page, incompleteHistory: true };
        return page;
      },
      undefined,
      seek
    );
    // Cursor before the target, too little newer context, and unreadable speculative pages.
    for (const cursor of ['3', '8', '40', '13', undefined]) {
      seek.mockResolvedValueOnce(cursor);
      await expect(query.window(mar, ref('record-4', 5))).resolves.toEqual(expected);
    }
    seek.mockResolvedValueOnce('12');
    await expect(query.window(mar, ref('removed', 5))).rejects.toThrow(
      'SESSION_HISTORY_ANCHOR_NOT_FOUND'
    );
    seek.mockClear();
    await expect(query.window(mar, ref('record-4'))).resolves.toEqual(expected);
    expect(seek).not.toHaveBeenCalled();
  });

  it.each(['seek', 'nearby page'] as const)(
    'falls back from a stalled %s within the window budget and drains the read on stop',
    async (stalled) => {
      vi.useFakeTimers();
      const gate = Promise.withResolvers<void>();
      const mar = { ...main, runner: 'mar-agent' } as const;
      const entry = turn(mar, 0, 'Message');
      const { read } = service({
        main: [{ ...entry, items: [{ ...entry.items[0]!, historyRecordId: 'record' }] }]
      });
      const seek = vi.fn(async () => {
        if (stalled === 'seek') await gate.promise;
        return '2';
      });
      const query = new SessionHistoryQueryService(
        async (session, input) => {
          if (input.cursor === '2') await gate.promise;
          return read(session, input);
        },
        undefined,
        seek
      );
      try {
        const result = query.window(mar, {
          workspaceId: mar.workspaceId,
          sessionId: mar.id,
          messageRef: Buffer.from(
            JSON.stringify({ sessionId: mar.id, recordId: 'record', sequence: 1 })
          ).toString('base64url')
        });
        const expected = expect(result).resolves.toMatchObject({
          anchor: { segmentId: 'turn-0:segment:0', itemId: 'item-0' },
          beforeCursor: null,
          afterCursor: null
        });
        await vi.advanceTimersByTimeAsync(1_000);
        await expected;
        expect(read).toHaveBeenCalledExactlyOnceWith(mar, { limit: 16, persisted: true });
        const stopped = vi.fn();
        const stopping = query.stop().then(stopped);
        await vi.advanceTimersByTimeAsync(1);
        expect(stopped).not.toHaveBeenCalled();
        gate.resolve();
        await stopping;
        expect(stopped).toHaveBeenCalledOnce();
      } finally {
        gate.resolve();
        await query.stop();
        vi.useRealTimers();
      }
    }
  );

  it('never pages MAR history when a scan yields no hits or no transcript exists', async () => {
    const mar = { ...main, runner: 'mar-agent', externalSessionId: 'transcript' } as const;
    const completed = { ...mar, id: 'completed' };
    const published = { ...mar, id: 'published' };
    const live = { ...mar, id: 'live', externalSessionId: null };
    const native = { ...main, runner: 'codex', id: 'native' } as const;
    const { read } = service({
      main: [turn(mar, 1, 'Unscanned needle')],
      live: [turn(live, 2, 'Live needle')],
      native: [turn(native, 3, 'Native needle')]
    });
    const scanner = new SessionHistoryQueryService(read, async (sessions, _input, accept) => {
      expect(new Set(sessions)).toEqual(new Set([completed, mar, published]));
      const candidate = { recordId: 'record', timestamp: '2026-01-01T00:00:00.000Z' };
      await accept(mar, { ...candidate, text: 'Not a match' });
      await accept(published, { ...candidate, text: 'Published needle' });
      return false;
    });
    const hits = vi.fn();
    await expect(
      scanner.scan(
        { workspaceId: main.workspaceId, query: 'needle', signal: new AbortController().signal },
        { sessions: [completed, mar, published, live, native], partial: false },
        hits
      )
    ).resolves.toBe(false);
    expect(read.mock.calls.map(([session]) => session.id)).toEqual([native.id]);
    expect(hits.mock.calls.map(([hit]) => hit)).toEqual([
      expect.objectContaining({ sessionId: published.id, messageRef: expect.any(String) }),
      expect.objectContaining({ sessionId: native.id, itemId: 'item-3' })
    ]);
  });

  it('returns the first MAR matches after an empty slice without starting another history read', async () => {
    const mar = { ...main, runner: 'mar-agent' } as NodeAgentSession;
    const rows = Array.from({ length: 20 }, (_, index) =>
      turn(mar, index, index === 3 ? 'Recent needle' : index === 0 ? 'Older needle' : 'No match')
    );
    const { read, query } = service({ main: rows }, 1);
    const input = { workspaceId: mar.workspaceId, query: 'Needle' };
    const candidates = { sessions: [mar], partial: false };
    const empty = await query.search(input, candidates);
    expect(empty.matches).toEqual([]);
    expect(empty.nextCursor).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(16);

    const first = await query.search({ ...input, cursor: empty.nextCursor! }, candidates);
    expect(first.matches.map(({ itemId }) => itemId)).toEqual(['item-3']);
    expect(first.nextCursor).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(17);
    expect(read).toHaveBeenLastCalledWith(mar, { cursor: '4', limit: 16 });

    const older = await query.search({ ...input, cursor: first.nextCursor! }, candidates);
    expect(older).toMatchObject({
      matches: [{ itemId: 'item-0' }],
      nextCursor: null,
      partial: false
    });
  });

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
    const input = { workspaceId: main.workspaceId, query: 'A+B' };
    const candidates = {
      sessions: [main, child, first, other, { ...main, id: 'unavailable' }],
      partial: false
    };
    const initial = sessionHistorySearchPageSchema.parse(await query.search(input, candidates));
    expect(initial.nextCursor).not.toBeNull();
    expect(initial.matches.map(({ sessionId }) => sessionId)).toEqual(['first']);
    const page = sessionHistorySearchPageSchema.parse(
      await query.search({ ...input, cursor: initial.nextCursor! }, candidates)
    );
    expect({ ...page, matches: [...initial.matches, ...page.matches] }).toEqual({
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
    const { query } = service({ main: rows }, rows.length);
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
    expect(continued.matches).toHaveLength(1);
  });

  it('does not certify complete coverage when the session being continued leaves the catalog', async () => {
    const remaining = { ...main, id: 'remaining' };
    const { query } = service(
      {
        main: [turn(main, 1, 'Older needle'), turn(main, 2, 'First needle')],
        remaining: [turn(remaining, 3, 'Remaining needle')]
      },
      1
    );
    const input = { workspaceId: main.workspaceId, query: 'needle' };
    const first = await query.search(input, { sessions: [main, remaining], partial: false });
    expect(first.matches.map(({ sessionId }) => sessionId)).toEqual([main.id]);
    expect(first.nextCursor).not.toBeNull();
    const next = await query.search(
      { ...input, cursor: first.nextCursor! },
      { sessions: [remaining], partial: false }
    );
    expect(next).toMatchObject({
      matches: [{ sessionId: remaining.id }],
      partial: true,
      nextCursor: null
    });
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
    const input = { workspaceId: main.workspaceId, query: 'Needle' };
    const candidates = { sessions: [main], partial: false };
    const page = await query.search(input, candidates);
    expect(page.matches.map(({ itemId }) => itemId)).toEqual(['item-1']);
    expect(page.nextCursor).not.toBeNull();
    await expect(query.search({ ...input, cursor: page.nextCursor! }, candidates)).resolves.toEqual(
      {
        matches: [],
        nextCursor: null,
        partial: true
      }
    );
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
