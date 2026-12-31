vi.mock('ws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ws')>();
  const { mockedWebSocket } = await import('./support/control-socket.js');
  return { ...actual, default: mockedWebSocket(actual.default) };
});
import { connectTestSocket, disconnectTestSocket } from './support/control-socket.js';
import { describe, expect, it, vi } from 'vitest';
import { conversationSegmentSchema, serializeComposerTag } from '@myagentroam/protocol';
import {
  ConversationSegmentService,
  conversationSegmentIdentityForItem,
  conversationSegments
} from '../../src/service/conversation-segment-service.js';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';
import { projectMarAgentHistory } from '../../src/runner/mar-agent/history-projection.js';
import type { NodeConversationTurn } from '../../src/runtime-model.js';
import type { NodeAgentSession } from '../../src/session/contracts.js';
import { capabilities, captureSocket } from './support/codex-connector.js';
import { createTestSessionWatch } from './support/conversation-watch.js';

function item(id: string, kind: string) {
  const payload: Record<string, unknown> =
    kind === 'assistant_message'
      ? { text: id, format: 'markdown', model: null }
      : kind === 'user_message'
        ? { clientMessageId: null, text: id, contexts: [], delivery: 'ACCEPTED' }
        : { text: id };
  return {
    id,
    sessionId: 'session-1',
    turnId: 'turn-1',
    runId: 'run-1',
    parentItemId: null,
    sourceSequence: 1,
    revision: 0,
    kind,
    status: 'COMPLETED',
    payload,
    startedAt: 1,
    completedAt: 1
  };
}

function turn(id: string, kinds: readonly string[]) {
  return {
    id,
    sessionId: 'session-1',
    runId: `run-${id}`,
    userItemId: null,
    status: 'SUCCEEDED',
    model: null,
    effort: null,
    access: null,
    items: kinds.map((kind, index) => ({ ...item(`${id}-${index}`, kind), turnId: id })),
    startedAt: 1,
    completedAt: 2
  };
}

describe('Node Conversation Segment', () => {
  it('keeps long input keys intact without overflowing or aliasing segment addresses', () => {
    const ids = new Set<string>();
    for (const key of ['k'.repeat(238), 'k'.repeat(511) + 'a', 'k'.repeat(511) + 'b']) {
      const value = turn('turn-1', ['user_message']);
      value.items[0]!.payload.clientMessageId = key;
      const source = value as NodeConversationTurn;
      const segment = conversationSegmentSchema.parse(conversationSegments(source)[0]);
      if (key.length === 238) expect(segment.id).toBe(`message:${key}:segment:0`);
      expect(segment.items[0]?.payload).toMatchObject({ clientMessageId: key });
      expect(conversationSegmentIdentityForItem(source, value.items[0]!.id).id).toBe(segment.id);
      expect(
        conversationSegmentIdentityForItem(
          { ...source, pendingInitialInput: key },
          value.items[0]!.id
        ).id
      ).toBe(segment.id);
      ids.add(segment.id);
    }
    expect(ids.size).toBe(3);
  });
  it('keeps observed snapshots bounded while earlier user inputs and Rewind boundaries remain paginated', async () => {
    let active = true;
    const session = {
      id: 'session-1',
      workspaceId: 'workspace-1',
      externalSessionId: 'native-1'
    } as never;
    const original = turn(
      'many-segments',
      Array.from({ length: 36 }, () => ['user_message', 'assistant_message']).flat()
    );
    const readPage = vi.fn(async () => ({
      turns: active
        ? [original]
        : [{ ...original, rewind: { before: null, after: 'native-many-segments' } }],
      nextCursor: null,
      snapshotSequence: active ? 0 : 1,
      source: active ? ('runtime' as const) : ('official' as const),
      readAt: 1,
      latestVisibleAt: 1
    }));
    const segments = new ConversationSegmentService(readPage);
    const snapshots: ReturnType<typeof segments.projectInitial>[] = [];
    const watch = createTestSessionWatch({
      resolve: async () => session,
      hasActiveRun: () => active,
      refreshActivity: async () => undefined,
      present: () => session,
      readPage,
      projectInitialPage: (selected, history, _unit, limit) =>
        segments.projectInitial(selected, history, limit),
      emitSession: vi.fn(),
      emitPage: vi.fn(),
      emitWatchEvent: (event) => {
        const frame = event as { type: string; payload: unknown };
        if (frame.type === 'watch.session.snapshot') snapshots.push(frame.payload as never);
      }
    });
    try {
      await watch.operations()['session.watch']!({
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        workbenchConnectionId: 'connection-segments',
        watchId: 'watch-segments',
        mode: 'initial',
        unit: 'SEGMENT'
      });
      await vi.waitFor(() => expect(snapshots).toHaveLength(1));
      expect(snapshots[0]!.segments).toHaveLength(6);
      active = false;
      watch.emitRealtime('session-1', {
        sequence: 1,
        category: 'session',
        payload: { session: { id: 'session-1', activity: 'IDLE' } }
      });
      await vi.waitFor(() => expect(snapshots).toHaveLength(2));
      expect(snapshots[1]!.segments).toHaveLength(6);
      expect(snapshots[1]!.segments[0]!.items[0]!.id).toBe('many-segments-60');
      expect(snapshots[1]!.segments.every((segment) => segment.rewind !== undefined)).toBe(true);
      const loaded = [...snapshots[1]!.segments];
      let cursor = snapshots[1]!.nextCursor;
      for (let page = 0; cursor !== null && page < 10; page += 1) {
        const older = await segments.read(session, { cursor, limit: 3 });
        expect(older.segments).toHaveLength(3);
        expect(older.segments.every((segment) => segment.rewind !== undefined)).toBe(true);
        loaded.unshift(...older.segments);
        cursor = older.nextCursor;
      }
      expect(cursor).toBeNull();
      expect(loaded).toHaveLength(36);
      expect(loaded.flatMap((segment) => segment.items.map(({ id }) => id))).toEqual(
        original.items.map(({ id }) => id)
      );
      expect(snapshots).toHaveLength(2);
    } finally {
      watch.clear();
    }
  });

  it.each([false, true])(
    'sends six complete Segments on initial Watch and revisit, with three more per cursor: running=%s',
    async (running) => {
      const session = { id: 'session-1', workspaceId: 'workspace-1' } as never;
      const page = {
        turns: Array.from({ length: 10 }, (_, index) =>
          turn(`turn-${index}`, ['user_message', 'assistant_message'])
        ),
        nextCursor: null,
        snapshotSequence: 0,
        source: running ? ('runtime' as const) : ('native' as const),
        readAt: 1,
        latestVisibleAt: 1
      };
      const segments = new ConversationSegmentService(async () => page);
      const snapshots: ReturnType<typeof segments.projectInitial>[] = [];
      const readPage = vi.fn(async (_session: unknown, limit: number) => ({
        ...page,
        turns: page.turns.slice(-limit),
        nextCursor: page.turns.length > limit ? 'earlier-turns' : null
      }));
      const service = createTestSessionWatch({
        resolve: async () => session,
        hasActiveRun: () => running,
        refreshActivity: async () => undefined,
        present: () => ({ activity: running ? 'RUNNING' : 'IDLE' }),
        readPage,
        projectInitialPage: (selected, history, _unit, limit) =>
          segments.projectInitial(selected, history, limit),
        emitSession: vi.fn(),
        emitPage: vi.fn(),
        emitWatchEvent: (event) => {
          const envelope = event as { type: string; payload: unknown };
          if (envelope.type === 'watch.session.snapshot') snapshots.push(envelope.payload as never);
        },
        nodeGeneration: () => 'test-generation'
      });
      try {
        for (const [index, watchId] of ['initial', 'revisit'].entries()) {
          await service.operations()['session.watch']!({
            sessionId: 'session-1',
            workspaceId: 'workspace-1',
            workbenchConnectionId: 'connection-1',
            watchId,
            mode: 'initial',
            unit: 'SEGMENT'
          });
          await vi.waitFor(() => expect(snapshots).toHaveLength(index + 1));
          expect(snapshots[index]?.segments.map((entry) => entry.turnId)).toEqual([
            'turn-4',
            'turn-5',
            'turn-6',
            'turn-7',
            'turn-8',
            'turn-9'
          ]);
          expect(snapshots[index]?.segments.every((entry) => entry.items.length === 2)).toBe(true);
        }
        expect(readPage.mock.calls.map((call) => call[1])).toEqual(running ? [30, 30] : [6, 6]);
        const older = await segments.read(session, { cursor: snapshots[0]!.nextCursor!, limit: 3 });
        expect(older.segments.map((entry) => entry.turnId)).toEqual(['turn-1', 'turn-2', 'turn-3']);
        const oldest = await segments.read(session, { cursor: older.nextCursor!, limit: 3 });
        expect(oldest.segments.map((entry) => entry.turnId)).toEqual(['turn-0']);
        expect(oldest.nextCursor).toBeNull();
      } finally {
        service.clear();
      }
    }
  );

  it('preserves the final Turn completion time without changing earlier segment boundaries', () => {
    const original = turn('finished', [
      'user_message',
      'assistant_message',
      'tool_call',
      'assistant_message'
    ]);
    const segments = conversationSegments({ ...original, runId: null, completedAt: 9000 });
    expect(segments.map((segment) => segment.completedAt)).toEqual([1, 9000]);
    expect(segments.map((segment) => segment.turnId)).toEqual(['finished', 'finished']);
    expect(segments.every((segment) => segment.runId === null)).toBe(true);
    const withoutEnd = conversationSegments({ ...original, runId: null, completedAt: null });
    expect(withoutEnd.at(-1)?.completedAt).toBeNull();
  });

  it('keeps the Segment identity stable when Runtime and native history use different Turn IDs', () => {
    const runtime = structuredClone(turn('runtime-turn', ['user_message']));
    const official = structuredClone(turn('native-turn', ['user_message']));
    runtime.items[0]!.payload = {
      ...runtime.items[0]!.payload,
      clientMessageId: 'submission-1'
    };
    official.items[0]!.payload = {
      ...official.items[0]!.payload,
      clientMessageId: 'submission-1'
    };

    expect(conversationSegments(runtime)[0]?.id).toBe(conversationSegments(official)[0]?.id);
    expect(
      conversationSegmentIdentityForItem(runtime, runtime.items[0]!.id, 'user_message')
    ).toEqual({
      id: conversationSegments(runtime)[0]!.id,
      index: 0
    });

    const distinct = structuredClone(turn('another-native-turn', ['user_message']));
    distinct.items[0]!.payload = {
      ...distinct.items[0]!.payload,
      clientMessageId: 'submission-2'
    };
    expect(conversationSegments(distinct)[0]?.id).not.toBe(conversationSegments(runtime)[0]?.id);
  });

  it('keeps the first submission identity when a bootstrap Session is promoted to its native ID', () => {
    const bootstrap = structuredClone(turn('runtime-turn', ['user_message']));
    const native = structuredClone(turn('native-turn', ['user_message']));
    bootstrap.sessionId = 'bootstrap-session';
    native.sessionId = 'native-session';
    bootstrap.items[0]!.payload.clientMessageId = 'initial-submission';
    native.items[0]!.payload.clientMessageId = 'initial-submission';

    expect(conversationSegments(bootstrap)[0]?.id).toBe(conversationSegments(native)[0]?.id);
    expect(
      conversationSegmentIdentityForItem(bootstrap, bootstrap.items[0]!.id, 'user_message').id
    ).toBe(conversationSegments(native)[0]?.id);
  });

  it('derives an empty first Segment for an empty Turn and preserves the pagination boundary', () => {
    const segments = conversationSegments(turn('turn-empty', []));
    expect(segments).toEqual([
      expect.objectContaining({
        id: 'turn-empty:segment:0',
        turnId: 'turn-empty',
        index: 0,
        items: []
      })
    ]);
  });

  it('ends the current Segment at Agent output and returns stable boundaries for history and realtime Items', () => {
    const baseTurn = turn('turn-1', [
      'user_message',
      'reasoning_summary',
      'assistant_message',
      'tool_call',
      'assistant_message',
      'user_input_request'
    ]);
    const managedTurn: Parameters<typeof conversationSegments>[0] = {
      ...baseTurn,
      status: 'RUNNING',
      rewind: { before: null, after: 'native-turn-1' },
      items: baseTurn.items.map((entry, index) => (index === 5 ? { ...entry, runId: null } : entry))
    };
    const segments = conversationSegments(managedTurn);

    expect(segments.map((segment) => segment.items.map((entry) => entry.kind))).toEqual([
      ['user_message', 'reasoning_summary', 'assistant_message'],
      ['tool_call', 'assistant_message'],
      ['user_input_request']
    ]);
    expect(segments[1]?.id).toBe('turn-1:segment:1');
    expect(segments[1]?.items.every((entry) => entry.segmentIndex === 1)).toBe(true);
    expect(
      segments
        .flatMap((segment) => segment.items)
        .every((entry) => entry.runId === managedTurn.runId)
    ).toBe(true);
    expect(segments.map((segment) => segment.status)).toEqual([
      'SUCCEEDED',
      'SUCCEEDED',
      'RUNNING'
    ]);
    expect(segments.map((segment) => segment.rewind)).toEqual([
      { before: null, after: 'native-turn-1' },
      { before: null, after: 'native-turn-1' },
      { before: null, after: 'native-turn-1' }
    ]);
    expect(
      conversationSegmentIdentityForItem(
        turn('turn-1', ['assistant_message', 'tool_call']),
        'turn-1-1'
      )
    ).toEqual({ id: 'turn-1:segment:1', index: 1 });
    const lateToolTurn = turn('turn-1', ['tool_call', 'assistant_message']) as never as {
      runId: string;
      items: Array<{ id: string }>;
    };
    lateToolTurn.items[0]!.id = `${lateToolTurn.runId}:tool-1`;
    expect(
      conversationSegmentIdentityForItem(lateToolTurn as never, 'tool-1', 'tool_call')
    ).toEqual({ id: 'turn-1:segment:0', index: 0 });
    expect(
      conversationSegmentIdentityForItem(
        turn('turn-1', ['assistant_message', 'tool_call']),
        'new-item'
      )
    ).toEqual({ id: 'turn-1:segment:1', index: 1 });
    expect(
      conversationSegmentIdentityForItem(
        turn('turn-1', ['assistant_message']),
        'completed-agent-item',
        'assistant_message'
      )
    ).toEqual({ id: 'turn-1:segment:0', index: 0 });
    expect(
      conversationSegmentIdentityForItem(
        turn('turn-1', ['assistant_message', 'tool_call']),
        'next-agent-item',
        'assistant_message'
      )
    ).toEqual({ id: 'turn-1:segment:1', index: 1 });
  });

  it('keeps consecutive Agent messages in one Segment and creates a new boundary before a later non-Agent Item', () => {
    const segments = conversationSegments(
      turn('turn-continuous-agent', [
        'user_message',
        'assistant_message',
        'assistant_message',
        'tool_call',
        'assistant_message',
        'assistant_message'
      ])
    );

    expect(segments.map((segment) => segment.items.map((entry) => entry.kind))).toEqual([
      ['user_message', 'assistant_message', 'assistant_message'],
      ['tool_call', 'assistant_message', 'assistant_message']
    ]);
    expect(
      conversationSegmentIdentityForItem(
        turn('turn-continuous-agent', ['assistant_message']),
        'next-agent',
        'assistant_message'
      )
    ).toEqual({ id: 'turn-continuous-agent:segment:0', index: 0 });
    expect(
      conversationSegmentIdentityForItem(
        turn('turn-agent-then-tool', ['assistant_message']),
        'next-tool',
        'tool_call'
      )
    ).toEqual({ id: 'turn-agent-then-tool:segment:1', index: 1 });
  });

  it('shows the Turn input before work and keeps subsequent messages from the same session grouped', () => {
    const nativeTurnId = 'native-turn';
    const source = serializeComposerTag('mar_session_origin', {
      sessionId: 'parent-session',
      name: 'Parent task',
      relation: 'parent'
    });
    const [native] = projectMarAgentHistory(
      { id: 'session-1' } as NodeAgentSession,
      ['Initial task', 'Follow-up'].map((text, index) => ({
        kind: 'user' as const,
        sessionId: 'session-1',
        executionId: 'execution-1',
        turnId: nativeTurnId,
        sequence: index + 1,
        timestamp: new Date(1_000 * (index + 1)).toISOString(),
        text: `${text}\n${source}`
      }))
    );
    const [opener, update] = native!.items;
    const work = item('tool', 'tool_call');
    const reply = item('reply', 'assistant_message');
    const next = item('next-tool', 'tool_call');
    const input = {
      ...native!,
      items: [opener!, work, reply, update!, next].map((entry) => ({
        ...entry,
        turnId: nativeTurnId,
        runId: null
      }))
    };
    const segments = conversationSegments(input);
    expect(segments.map(({ items }) => items.map(({ id }) => id))).toEqual([
      [opener?.id, work.id, reply.id, update?.id],
      [next.id]
    ]);
    const [initial, tool, , followUp] = segments[0]!.items;
    expect(initial?.processGroup).toBeUndefined();
    expect(initial?.payload).toMatchObject({ text: `Initial task\n${source}` });
    expect(tool?.processGroup).toEqual({ id: expect.any(String), isStart: true });
    expect(followUp?.processGroup).toEqual({ id: tool?.processGroup?.id });
    expect(segments[0]?.rewind).toEqual({ before: null, after: nativeTurnId });
    for (const segment of segments) {
      for (const entry of segment.items) {
        expect(conversationSegmentIdentityForItem(input, entry.id, entry.kind)).toEqual({
          id: segment.id,
          index: segment.index
        });
      }
    }
  });

  it.each([
    ['child', undefined, true],
    ['descendant', undefined, true],
    ['other', undefined, false],
    ['child', 'start', false],
    ['parent', 'continue', true],
    ['other', 'continue', true]
  ] as const)(
    'projects a native Turn opener from %s with delivery %s',
    (relation, delivery, grouped) => {
      const origin = serializeComposerTag('mar_session_origin', {
        sessionId: 'sender',
        name: 'Reviewer',
        sendId: crypto.randomUUID(),
        relation,
        delivery
      });
      const [native] = projectMarAgentHistory({ id: 'session-1' } as NodeAgentSession, [
        {
          kind: 'user',
          sessionId: 'session-1',
          executionId: 'next',
          turnId: 'next-turn',
          sequence: 42,
          timestamp: new Date(1000).toISOString(),
          text: `${origin}\nReview complete`
        }
      ]);
      const message = conversationSegments(native!)[0]!.items[0]!;
      expect(message.id).toBe(native!.userItemId);
      if (grouped) expect(message.processGroup).toMatchObject({ isStart: true });
      else expect(message.processGroup).toBeUndefined();
    }
  );

  it('keeps an explicit Run start outside work when the Turn lacks the original input ID', () => {
    const snapshot = turn('partial', ['user_message', 'tool_call']);
    snapshot.items[0]!.payload.text = serializeComposerTag('mar_session_origin', {
      sessionId: 'sender',
      name: 'Reviewer',
      relation: 'child',
      sendId: crypto.randomUUID(),
      delivery: 'start'
    });
    const [message, tool] = conversationSegments(snapshot)[0]!.items;
    expect(message?.processGroup).toBeUndefined();
    expect(tool?.processGroup?.isStart).toBe(true);
  });

  it('shows a send opening a later Turn outside work even when history starts there', () => {
    const source = serializeComposerTag('mar_session_origin', {
      sessionId: 'sender',
      name: 'Peer',
      relation: 'other',
      sendId: crypto.randomUUID()
    });
    const [native] = projectMarAgentHistory({ id: 'session-1' } as NodeAgentSession, [
      {
        kind: 'user',
        sessionId: 'session-1',
        executionId: 'later',
        turnId: 'later-turn',
        sequence: 42,
        timestamp: new Date(1000).toISOString(),
        text: `${source}\nReview complete`
      }
    ]);
    const work = { ...item('tool', 'tool_call'), turnId: native!.id, runId: null };
    const [message, tool] = conversationSegments({
      ...native!,
      items: [...native!.items, work]
    })[0]!.items;
    expect(message?.id).toBe(native!.userItemId);
    expect(message?.processGroup).toBeUndefined();
    expect(message?.payload).toMatchObject({ text: `${source}\nReview complete` });
    expect(tool?.processGroup).toEqual({ id: expect.any(String), isStart: true });
    const live = turn('runtime', ['user_message', 'tool_call']);
    live.items[0]!.payload.text = `${source}\nReview complete`;
    const liveItems = conversationSegments({
      ...live,
      userItemId: live.items[0]!.id,
      items: [live.items[0]!, { ...live.items[1]!, sourceItemId: work.id }]
    })[0]!.items;
    expect(liveItems.map((entry) => entry.processGroup)).toEqual([
      message?.processGroup,
      tool?.processGroup
    ]);

    // The same send delivered during a Turn still anchors work across different item IDs.
    const inProgress = (input: NodeConversationTurn) => {
      const first = { ...input.items[0]!, id: 'first', payload: { text: 'Original task' } };
      return conversationSegments({
        ...input,
        userItemId: first.id,
        items: [first, ...input.items]
      })[0]!.items;
    };
    const [, update, next] = inProgress({ ...native!, items: [...native!.items, work] });
    expect(update?.processGroup).toEqual({ id: expect.any(String), isStart: true });
    expect(next?.processGroup).toEqual({ id: update?.processGroup?.id });
    expect(inProgress(live).map((entry) => entry.processGroup)).toEqual([
      undefined,
      update?.processGroup,
      next?.processGroup
    ]);

    // Reproject old snapshots that grouped the opener and its first tool together.
    const restored = conversationSegments({
      ...native!,
      items: [
        { ...native!.items[0]!, processGroup: { id: 'old', isStart: true } },
        { ...work, processGroup: { id: 'old' } }
      ]
    });
    expect(restored[0]!.items.map((entry) => entry.processGroup)).toEqual([
      undefined,
      tool?.processGroup
    ]);
  });

  it('projects cross-session messages into work without changing reply Segment boundaries', () => {
    const base = turn('collaboration', [
      'tool_call',
      'user_message',
      'tool_call',
      'assistant_message',
      'user_message',
      'assistant_message',
      'user_message',
      'tool_call',
      'user_message',
      'tool_call'
    ]);
    const items = base.items.map((entry, index) => {
      if (index === 8)
        return {
          ...entry,
          payload: {
            ...entry.payload,
            text: serializeComposerTag('mar_channel', {
              source: 'WEB_SHARE',
              channelId: 'share',
              senderId: 'reader',
              name: 'Reader'
            })
          }
        };
      if (index !== 1 && index !== 4 && index !== 6) return entry;
      return {
        ...entry,
        payload: {
          ...entry.payload,
          text: [
            serializeComposerTag('mar_steer', { message: 'An update' }),
            serializeComposerTag('mar_session_origin', {
              sessionId: `source-${index}`,
              name: 'Collaborator',
              relation: index === 1 ? 'parent' : index === 4 ? 'child' : 'other'
            })
          ].join('\n')
        }
      };
    });
    const input = { ...base, items };
    const segments = conversationSegments(input);
    expect(segments.map(({ items }) => items.map(({ id }) => id))).toEqual([
      items.slice(0, 7).map(({ id }) => id),
      items.slice(7).map(({ id }) => id)
    ]);
    const projected = segments.flatMap(({ items }) => items);
    expect(projected[0]?.processGroup?.isStart).toBe(true);
    expect(projected[1]?.processGroup).toEqual({ id: projected[0]?.processGroup?.id });
    expect(projected[2]?.processGroup).toEqual(projected[1]?.processGroup);
    expect(projected[4]?.processGroup).toEqual(projected[1]?.processGroup);
    expect(projected[6]?.processGroup).toEqual(projected[1]?.processGroup);
    expect(projected[7]?.processGroup?.id).not.toBe(projected[6]?.processGroup?.id);
    expect(projected[8]?.processGroup).toBeUndefined();
    expect(projected[9]?.processGroup?.id).not.toBe(projected[7]?.processGroup?.id);
    for (const entry of projected) {
      expect(conversationSegmentIdentityForItem(input, entry.id, entry.kind)).toEqual({
        id: entry.segmentId,
        index: entry.segmentIndex
      });
    }
  });

  it('does not fold control messages or inputs without a different source session', () => {
    const origin = serializeComposerTag('mar_session_origin', {
      sessionId: 'peer',
      sendId: crypto.randomUUID(),
      delivery: 'continue',
      name: 'Collaborator'
    });
    for (const text of [
      serializeComposerTag('mar_session_origin', {}),
      `${origin}\n${serializeComposerTag('mar_goal_start', { objective: 'Work' })}`,
      `${origin}\n${serializeComposerTag('mar_goal_continue', {})}`,
      `${origin}\n${serializeComposerTag('mar_restart', {})}`,
      `${origin}\n${serializeComposerTag('mar_schedule', { objective: 'Work' })}`,
      `${origin}\n${serializeComposerTag('mar_channel', {
        source: 'WEB_SHARE',
        channelId: 'share',
        senderId: 'reader',
        name: 'Reader'
      })}`,
      serializeComposerTag('mar_session_origin', { sessionId: 'session-1', name: 'Self' })
    ]) {
      const base = turn('controls', ['tool_call', 'user_message', 'tool_call']);
      base.items[1]!.payload.text = text;
      const [first, user, next] = conversationSegments(base)[0]!.items;
      expect(user?.processGroup).toBeUndefined();
      expect(next?.processGroup?.id).not.toBe(first?.processGroup?.id);
    }
  });

  it('sends only the normalized realtime Item without repeating the existing large Turn', () => {
    const database = new NodeDatabase(':memory:', 'conversation-segment-item-patch');
    const workspace = database.saveWorkspace({
      path: '/workspace-segment-item-patch',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      capabilities: capabilities(),
      database
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { readonly id: string };
        createMessageRun(input: Record<string, unknown>): { readonly run: { readonly id: string } };
        conversationTurnForRun(runId: string): NodeConversationTurn | undefined;
        createQueueItem(input: Record<string, unknown>): unknown;
        claimNextQueueItem(sessionId: string): { turn: { id: string } } | undefined;
      };
      nativeSessionWatchService: {
        emitRealtime(sessionId: string, event: { category: string; payload: unknown }): boolean;
      };
      runEventService: { flushPendingText(runId: string): void };
      emitRunEvent(
        runId: string,
        eventType: string,
        payload: unknown,
        status?: 'STARTING' | 'RUNNING'
      ): void;
      emitConversationItem(runId: string, item: unknown): void;
    };
    const emitRealtime = vi.spyOn(internals.nativeSessionWatchService, 'emitRealtime');
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path
    });
    const run = internals.runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'segment-item-patch',
      content: `Test Item delta\n${serializeComposerTag('mar_session_origin', {
        sessionId: 'peer',
        name: 'Peer'
      })}`
    }).run;
    internals.emitRunEvent(run.id, 'run.started', {}, 'STARTING');
    internals.emitRunEvent(run.id, 'run.running', {}, 'RUNNING');
    internals.emitConversationItem(run.id, {
      itemId: 'large-tool',
      kind: 'tool_call',
      status: 'COMPLETED',
      payload: { outputSummary: 'x'.repeat(256 * 1024) }
    });
    const workGroup = (
      emitRealtime.mock.lastCall?.[1].payload as {
        item?: { processGroup?: { id: string } };
      }
    ).item?.processGroup;
    expect(workGroup).toEqual({ id: expect.any(String), isStart: true });
    const liveTurn = internals.runtime.conversationTurnForRun(run.id)!;
    const initialInput = conversationSegments(liveTurn)[0]?.items[0];
    expect(initialInput).toMatchObject({
      id: liveTurn.userItemId,
      kind: 'user_message',
      segmentIndex: 0
    });
    expect(initialInput?.processGroup).toBeUndefined();
    emitRealtime.mockClear();

    internals.emitRunEvent(run.id, 'text.delta', { text: 'Continue' });
    internals.runEventService.flushPendingText(run.id);

    expect(emitRealtime).toHaveBeenCalledOnce();
    const deltaPayload = emitRealtime.mock.calls[0]?.[1].payload as Record<string, unknown>;
    expect(deltaPayload).toEqual(
      expect.objectContaining({
        sessionId: session.id,
        delta: expect.objectContaining({
          runId: run.id,
          text: 'Continue',
          turnId: expect.any(String),
          segmentId: expect.stringContaining(':segment:'),
          segmentIndex: expect.any(Number)
        })
      })
    );
    expect(deltaPayload).not.toHaveProperty('turn');
    expect(deltaPayload).not.toHaveProperty('segments');
    expect(JSON.stringify(deltaPayload).length).toBeLessThan(2_000);
    emitRealtime.mockClear();

    internals.emitConversationItem(run.id, {
      itemId: 'collaboration-update',
      kind: 'user_message',
      status: 'COMPLETED',
      payload: {
        text: `Agent update\n${serializeComposerTag('mar_session_origin', {
          sessionId: 'peer',
          name: 'Peer'
        })}`,
        clientMessageId: null,
        delivery: 'STEERED'
      }
    });
    expect(emitRealtime).toHaveBeenCalledOnce();
    expect(emitRealtime.mock.calls[0]?.[1].payload).toMatchObject({
      item: {
        itemId: 'collaboration-update',
        kind: 'user_message',
        segmentIndex: 0,
        processGroup: { id: workGroup?.id }
      }
    });
    emitRealtime.mockClear();
    internals.emitRunEvent(run.id, 'text.delta', { text: ' the reply' });
    internals.runEventService.flushPendingText(run.id);
    expect(emitRealtime.mock.calls[0]?.[1].payload).toMatchObject({
      delta: {
        itemId: (deltaPayload.delta as Record<string, unknown>).itemId,
        segmentIndex: 0,
        text: ' the reply'
      }
    });
    emitRealtime.mockClear();

    internals.emitConversationItem(run.id, {
      itemId: 'small-tool',
      kind: 'tool_call',
      status: 'COMPLETED',
      payload: { outputSummary: 'Completed' }
    });

    expect(emitRealtime).toHaveBeenCalledOnce();
    const event = emitRealtime.mock.calls[0]?.[1];
    const payload = event?.payload as Record<string, unknown>;
    expect(event?.category).toBe('conversation');
    expect(payload).toEqual(
      expect.objectContaining({
        sessionId: session.id,
        runId: run.id,
        item: expect.objectContaining({
          itemId: `${run.id}:small-tool`,
          kind: 'tool_call',
          status: 'COMPLETED',
          segmentId: expect.stringContaining(':segment:'),
          segmentIndex: 1,
          payload: { outputSummary: 'Completed' }
        })
      })
    );
    expect(payload).not.toHaveProperty('turn');
    expect(payload).not.toHaveProperty('segments');
    expect(JSON.stringify(payload).length).toBeLessThan(2_000);

    internals.runtime.createQueueItem({
      sessionId: session.id,
      clientMessageId: 'segment-next-message',
      content: 'Next message in the same Run'
    });
    const next = internals.runtime.claimNextQueueItem(session.id)!;
    internals.emitRunEvent(run.id, 'run.running', {}, 'RUNNING');
    emitRealtime.mockClear();
    internals.emitRunEvent(run.id, 'text.delta', { itemId: 'next-reply', text: 'Next reply' });
    internals.runEventService.flushPendingText(run.id);
    internals.emitConversationItem(run.id, {
      itemId: 'next-reply',
      kind: 'assistant_message',
      status: 'COMPLETED',
      payload: { text: 'Next reply', format: 'markdown', model: null }
    });
    const nextSegmentId = conversationSegments(next.turn as never)[0]!.id;
    expect(emitRealtime.mock.calls.map(([, event]) => event.payload)).toEqual([
      expect.objectContaining({
        delta: expect.objectContaining({
          runId: run.id,
          turnId: next.turn.id,
          segmentId: nextSegmentId,
          segmentIndex: 0,
          itemId: `${run.id}:next-reply`
        })
      }),
      expect.objectContaining({
        item: expect.objectContaining({
          turnId: next.turn.id,
          segmentId: nextSegmentId,
          segmentIndex: 0,
          itemId: `${run.id}:next-reply`
        })
      })
    ]);

    connector.stop();
  });

  it('reads an opaque cursor continuously within a Turn and across earlier Turn pages', async () => {
    const pages = new Map([
      [
        '',
        {
          turns: [
            turn('turn-2', ['user_message', 'assistant_message']),
            turn('turn-3', [
              'user_message',
              'assistant_message',
              'tool_call',
              'assistant_message',
              'reasoning_summary',
              'assistant_message'
            ])
          ],
          nextCursor: 'older-turns'
        }
      ],
      [
        'older-turns',
        {
          turns: [turn('turn-1', ['user_message', 'assistant_message'])],
          nextCursor: null
        }
      ]
    ]);
    const readTurns = vi.fn(async (_session, input) => ({
      ...(pages.get(input.cursor ?? '') ?? { turns: [], nextCursor: null }),
      snapshotSequence: 10,
      source: 'official' as const,
      readAt: 20,
      latestVisibleAt: 30
    }));
    const service = new ConversationSegmentService(readTurns as never);
    const session = { id: 'session-1' } as never;

    const latest = await service.read(session, { limit: 2 });
    expect(latest.segments.map((segment) => segment.id)).toEqual([
      'turn-3:segment:1',
      'turn-3:segment:2'
    ]);
    expect(latest.nextCursor).not.toBeNull();

    const middle = await service.read(session, { limit: 2, cursor: latest.nextCursor! });
    expect(middle.segments.map((segment) => segment.id)).toEqual([
      'turn-2:segment:0',
      'turn-3:segment:0'
    ]);

    const oldest = await service.read(session, { limit: 2, cursor: middle.nextCursor! });
    expect(oldest.segments.map((segment) => segment.id)).toEqual(['turn-1:segment:0']);
    expect(oldest.nextCursor).toBeNull();
  });

  it('resumes the containing Turn page instead of replaying newer history', async () => {
    const history = Array.from({ length: 100 }, (_, index) =>
      turn(`turn-${index}`, ['user_message', 'assistant_message', 'tool_call', 'assistant_message'])
    );
    const readTurns = vi.fn(async (_session, input) => {
      const end = input.cursor === undefined ? history.length : Number(input.cursor);
      const start = Math.max(0, end - input.limit);
      return {
        turns: history.slice(start, end),
        nextCursor: start === 0 ? null : String(start),
        snapshotSequence: 1,
        source: 'official' as const,
        readAt: 1,
        latestVisibleAt: 1
      };
    });
    const service = new ConversationSegmentService(readTurns as never);
    const session = { id: 'session-1' } as never;
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.read(session, {
        limit: 3,
        ...(cursor === undefined ? {} : { cursor })
      });
      seen.unshift(...page.segments.map((segment) => segment.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(seen).toEqual(history.flatMap(conversationSegments).map((segment) => segment.id));
    expect(readTurns.mock.calls[0]?.[1].limit).toBe(3);
    expect(readTurns.mock.calls.slice(1).every(([, input]) => input.limit === 1)).toBe(true);
    expect(readTurns.mock.calls.length).toBeLessThan(180);
  });

  it('accepts legacy boundaries but rejects malformed Turn-page positions', async () => {
    const readTurns = vi.fn(async () => ({
      turns: [turn('turn-1', ['user_message', 'assistant_message', 'tool_call'])],
      nextCursor: null,
      snapshotSequence: 1,
      source: 'official' as const,
      readAt: 1,
      latestVisibleAt: 1
    }));
    const service = new ConversationSegmentService(readTurns);
    const legacy = { version: 1, sessionId: 'session-1', beforeSegmentId: 'turn-1:segment:1' };
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    expect(
      (await service.read({ id: 'session-1' } as never, { cursor: encode(legacy) })).segments[0]?.id
    ).toBe('turn-1:segment:0');
    readTurns.mockClear();
    await expect(
      service.read({ id: 'session-1' } as never, { cursor: encode({ ...legacy, turnCursor: 42 }) })
    ).rejects.toThrow('EVENT_CURSOR_INVALID');
    expect(readTurns).not.toHaveBeenCalled();
  });

  it('rejects a cursor for another session or a nonexistent boundary', async () => {
    const service = new ConversationSegmentService(async () => ({
      turns: [turn('turn-1', ['assistant_message'])],
      nextCursor: null,
      snapshotSequence: 1,
      source: 'runtime',
      readAt: 1,
      latestVisibleAt: 1
    }));
    const cursor = Buffer.from(
      JSON.stringify({ version: 1, sessionId: 'other', beforeSegmentId: 'missing' })
    ).toString('base64url');

    await expect(service.read({ id: 'session-1' } as never, { cursor })).rejects.toThrow(
      'EVENT_CURSOR_INVALID'
    );
  });

  function verifyStreamedSegments(withCompact: boolean) {
    const database = new NodeDatabase(':memory:', 'conversation-segment-terminal');
    const workspace = database.saveWorkspace({
      path: '/workspace-segment-terminal',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      capabilities: capabilities(),
      database
    });
    const sent: { type: string; payload: Record<string, unknown> }[] = [];
    connectTestSocket(connector, captureSocket(sent));
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { readonly id: string };
        createMessageRun(input: Record<string, unknown>): {
          readonly run: { readonly id: string };
        };
      };
      emitRunEvent(
        runId: string,
        eventType: string,
        payload: unknown,
        status?: 'STARTING' | 'RUNNING' | 'SUCCEEDED'
      ): void;
      emitConversationItem(runId: string, item: unknown): void;
      emitWorkbenchEvent(category: string, payload: unknown): void;
      nativeSessionWatchService: {
        emitRealtime(sessionId: string, event: { category: string; payload: unknown }): boolean;
      };
    };
    const emitRealtime = vi.spyOn(internals.nativeSessionWatchService, 'emitRealtime');
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: withCompact ? 'mar-agent' : 'codex',
      cwd: workspace.path
    });
    const run = internals.runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'segment-terminal',
      content: 'Test Segment'
    }).run;
    internals.emitRunEvent(run.id, 'run.started', {}, 'STARTING');
    internals.emitRunEvent(run.id, 'run.running', {}, 'RUNNING');
    internals.emitRunEvent(run.id, 'text.delta', { text: 'Completed' });
    if (withCompact)
      internals.emitConversationItem(run.id, {
        itemId: 'compact',
        kind: 'context_compaction',
        status: 'IN_PROGRESS',
        payload: { phase: 'STARTED', mode: 'BLOCKING', stage: 'WAITING' }
      });
    internals.emitConversationItem(run.id, {
      itemId: 'tool-1',
      kind: 'tool_call',
      status: 'IN_PROGRESS',
      payload: { toolName: 'read' }
    });
    if (withCompact)
      internals.emitConversationItem(run.id, {
        itemId: 'tool-2',
        kind: 'tool_call',
        status: 'COMPLETED',
        payload: { toolName: 'inspect' }
      });
    internals.emitRunEvent(run.id, 'text.delta', { text: 'Continue and complete' });
    internals.emitConversationItem(run.id, {
      itemId: 'tool-1',
      kind: 'tool_call',
      status: 'COMPLETED',
      merge: true,
      payload: { outputSummary: 'Read completed' }
    });
    if (withCompact)
      internals.emitConversationItem(run.id, {
        itemId: 'compact',
        kind: 'context_compaction',
        status: 'COMPLETED',
        payload: {
          phase: 'COMPLETED',
          summary: null,
          trigger: 'AUTOMATIC',
          mode: 'BLOCKING',
          anchorItemId: `${run.id}:tool-1`
        }
      });
    internals.emitRunEvent(run.id, 'run.completed', { status: 'SUCCEEDED' }, 'SUCCEEDED');

    const toolEvents = emitRealtime.mock.calls.flatMap(([, event]) => {
      const payload = event.payload as { item?: { itemId?: string } };
      return payload.item?.itemId === `${run.id}:tool-1` ? [payload.item] : [];
    });
    expect(toolEvents).toEqual([
      expect.objectContaining({
        turnId: expect.any(String),
        segmentId: expect.stringContaining(':segment:1'),
        segmentIndex: 1,
        status: 'IN_PROGRESS'
      }),
      expect.objectContaining({
        turnId: expect.any(String),
        segmentId: expect.stringContaining(':segment:1'),
        segmentIndex: 1,
        status: 'COMPLETED'
      })
    ]);

    const snapshots = emitRealtime.mock.calls.flatMap(([, event]) => {
      const payload = event.payload as {
        turn?: { runId?: string };
        segments?: Array<{
          items: Array<{ kind: string; processGroup?: { id: string; isStart?: true } }>;
        }>;
      };
      return payload.turn?.runId === run.id
        ? (payload.segments?.filter((segment) =>
            segment.items.some((item) => item.kind === 'tool_call')
          ) ?? [])
        : [];
    });
    expect(snapshots).toHaveLength(withCompact ? 1 : 0);
    if (withCompact) {
      const markers = emitRealtime.mock.calls.flatMap(([, event]) => {
        const payload = event.payload as {
          item?: { kind: string; segmentIndex: number; status: string };
          segments?: Array<{
            index: number;
            items: Array<{ kind: string; status: string }>;
          }>;
        };
        return [
          ...(payload.item?.kind === 'context_compaction'
            ? [[payload.item.segmentIndex, payload.item.status]]
            : []),
          ...(payload.segments ?? []).flatMap(({ index, items }) =>
            items.flatMap(({ kind, status }) =>
              kind === 'context_compaction' ? [[index, status]] : []
            )
          )
        ];
      });
      expect(markers).toEqual([
        [0, 'IN_PROGRESS'],
        [1, 'COMPLETED']
      ]);
      const items = snapshots[0]?.items ?? [];
      expect(items.map(({ kind }) => kind)).toEqual([
        'tool_call',
        'tool_call',
        'assistant_message',
        'context_compaction'
      ]);
      expect(items[0]?.processGroup).toMatchObject({ isStart: true });
      expect(items[1]?.processGroup).toEqual({ id: items[0]?.processGroup?.id });
      expect(items[3]?.processGroup).toBeUndefined();
    }
    disconnectTestSocket(connector);
    connector.stop();
  }

  it('streams derived Segments without replaying a complete successful Runner Turn', () => {
    verifyStreamedSegments(false);
  });

  it('converges realtime Segments at Compact installation, not the earlier wait or anchor', () => {
    verifyStreamedSegments(true);
  });

  it('publishes exactly one complete Turn convergence frame for rejection and interruption terminal states', () => {
    const database = new NodeDatabase(':memory:', 'conversation-segment-terminal-dedup');
    const workspace = database.saveWorkspace({
      path: '/workspace-segment-terminal-dedup',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      capabilities: capabilities(),
      database
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { readonly id: string };
        createMessageRun(input: Record<string, unknown>): { readonly run: { readonly id: string } };
      };
      nativeSessionWatchService: {
        emitRealtime(sessionId: string, event: { category: string; payload: unknown }): boolean;
      };
      emitRunEvent(
        runId: string,
        eventType: string,
        payload: unknown,
        status: 'FAILED' | 'INTERRUPTED'
      ): void;
    };
    const emitRealtime = vi.spyOn(internals.nativeSessionWatchService, 'emitRealtime');
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path
    });

    for (const [eventType, status] of [
      ['run.rejected', 'FAILED'],
      ['run.interrupted', 'INTERRUPTED']
    ] as const) {
      const run = internals.runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: `terminal-dedup-${eventType}`,
        content: `Test ${eventType}`
      }).run;
      emitRealtime.mockClear();

      internals.emitRunEvent(run.id, eventType, { code: 'TEST_TERMINAL' }, status);

      const fullTurnFrames = emitRealtime.mock.calls
        .map(([, event]) => event)
        .filter(
          (event) =>
            event.category === 'conversation' &&
            typeof event.payload === 'object' &&
            event.payload !== null &&
            'turn' in event.payload
        );
      expect(fullTurnFrames).toHaveLength(1);
      expect(fullTurnFrames[0]?.payload).toEqual(
        expect.objectContaining({ turn: expect.objectContaining({ runId: run.id }) })
      );
    }

    connector.stop();
  });

  it('does not fall back to a complete Turn for a Runner internal event without projection changes', () => {
    const database = new NodeDatabase(':memory:', 'conversation-segment-internal-event');
    const workspace = database.saveWorkspace({
      path: '/workspace-segment-internal-event',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      capabilities: capabilities(),
      database
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { readonly id: string };
        createMessageRun(input: Record<string, unknown>): { readonly run: { readonly id: string } };
      };
      nativeSessionWatchService: {
        emitRealtime(sessionId: string, event: { category: string; payload: unknown }): boolean;
      };
      emitRunEvent(runId: string, eventType: string, payload: unknown): void;
    };
    const emitRealtime = vi.spyOn(internals.nativeSessionWatchService, 'emitRealtime');
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'claude-code',
      cwd: workspace.path
    });
    const run = internals.runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'internal-event',
      content: 'Test internal event'
    }).run;
    emitRealtime.mockClear();

    internals.emitRunEvent(run.id, 'runner.internal', {});

    const conversationFrames = emitRealtime.mock.calls
      .map(([, event]) => event)
      .filter((event) => event.category === 'conversation');
    expect(conversationFrames).toHaveLength(0);
    connector.stop();
  });
});
