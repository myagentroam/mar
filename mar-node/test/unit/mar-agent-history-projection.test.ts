import type { AgentEvent, AgentSessionHistoryEntry } from '@myagentroam/agent';
import { describe, expect, it } from 'vitest';
import { MarAgentConversationNormalizer } from '../../src/runner/mar-agent/conversation-normalizer.js';
import { projectMarAgentHistory } from '../../src/runner/mar-agent/history-projection.js';
import type { NodeAgentRun, NodeConversationTurn } from '../../src/runtime-model.js';
import { conversationSegments } from '../../src/service/conversation-segment-service.js';
import type { NodeAgentSession } from '../../src/session/contracts.js';
import { projectConversationEvent } from '../../src/session/runtime/conversation-projection.js';

const session = {
  id: 'session',
  runner: 'mar-agent',
  modelId: null,
  effort: null,
  access: null
} as NodeAgentSession;

describe('MAR Agent history projection', () => {
  it('replays a marked Thought title and never a legacy summary', () => {
    const title = '确认单写入者约束';
    const legacy = {
      ...eventBase(2, 'thought-turn'),
      type: 'thought.recorded',
      callId: 'legacy',
      summary: 'Old body is not a title'
    } as unknown as AgentEvent;
    const turns = projectMarAgentHistory(session, [
      entry({ ...eventBase(1, 'thought-turn'), type: 'thought.recorded', callId: 'new', title }),
      entry(legacy)
    ]);
    expect(turns[0]?.items.map(({ kind, payload }) => ({ kind, payload }))).toEqual([
      {
        kind: 'reasoning',
        payload: { representation: 'summary', sections: [{ index: 0, text: `✦ ${title}` }] }
      }
    ]);
  });

  it('bounds lookup and copy work as distinct items accumulate in a long Turn', () => {
    const size = 4_000;
    const entries = Array.from({ length: size }, (_, index) =>
      message(index + 1, 'long-turn', `message-${index}`, `Reply ${index}`)
    );
    const isProjectedPrefix = (items: readonly unknown[]) => {
      const first = items[0] as { id?: string; turnId?: string } | undefined;
      return first?.turnId === 'long-turn' && first.id === 'mar-agent-message:message-0';
    };
    let lookupCandidates = 0;
    let copiedItems = 0;
    const findIndex = Array.prototype.findIndex;
    const iterate = Array.prototype[Symbol.iterator];

    // Measure cumulative array work on the projected prefix, not on input or normalizer arrays.
    // Every lookup here is a miss, so findIndex examines the whole prefix. Spread copies it all.
    let turns: ReturnType<typeof projectMarAgentHistory>;
    try {
      Array.prototype.findIndex = function (...args: Parameters<typeof findIndex>) {
        if (isProjectedPrefix(this)) lookupCandidates += this.length;
        return findIndex.apply(this, args);
      };
      Array.prototype[Symbol.iterator] = function () {
        if (isProjectedPrefix(this)) copiedItems += this.length;
        return iterate.call(this);
      };
      turns = projectMarAgentHistory(session, entries);
    } finally {
      Array.prototype.findIndex = findIndex;
      Array.prototype[Symbol.iterator] = iterate;
    }

    expect(turns[0]?.items.map((item) => item.id)).toEqual(
      entries.map((_, index) => `mar-agent-message:message-${index}`)
    );
    expect.soft(lookupCandidates, 'candidates examined during lookup').toBeLessThanOrEqual(size);
    expect.soft(copiedItems, 'items copied from the accumulated array').toBeLessThanOrEqual(size);
  });

  it('updates the original item slot and start time without affecting another Turn with the same ID', () => {
    const turns = projectMarAgentHistory(session, [
      message(1, 'first', 'shared', 'Original reply'),
      message(2, 'second', 'shared', 'Independent reply'),
      message(3, 'first', 'later', 'Next reply'),
      message(4, 'first', 'shared', 'Updated reply'),
      message(5, 'third', 'shared', 'Third reply')
    ]);

    expect(turns.map(({ id, rewind }) => [id, rewind])).toEqual([
      ['first', { before: null, after: 'first' }],
      ['second', { before: 'first', after: 'second' }],
      ['third', { before: 'second', after: 'third' }]
    ]);
    expect(
      turns.map(({ items }) =>
        items.map(({ id, payload, startedAt, completedAt }) => ({
          id,
          payload,
          startedAt,
          completedAt
        }))
      )
    ).toMatchObject([
      [
        {
          id: 'mar-agent-message:shared',
          payload: { text: 'Updated reply' },
          startedAt: 1_000,
          completedAt: 4_000
        },
        { id: 'mar-agent-message:later', payload: { text: 'Next reply' } }
      ],
      [
        { id: 'mar-agent-message:shared', payload: { text: 'Independent reply' }, startedAt: 2_000 }
      ],
      [{ id: 'mar-agent-message:shared', payload: { text: 'Third reply' }, startedAt: 5_000 }]
    ]);
  });

  it('retains Compact mode and anchor when the terminal payload omits both', () => {
    const [turn] = projectMarAgentHistory(session, [
      message(1, 'turn', 'anchor', 'Before Compact'),
      entry({
        ...eventBase(2, 'turn'),
        type: 'context.compacting',
        compactionId: 'compact',
        async: true,
        stage: 'GENERATING',
        anchor: { kind: 'message', id: 'anchor' }
      }),
      message(3, 'turn', 'tail', 'After the anchor'),
      entry({
        ...eventBase(4, 'turn'),
        type: 'context.compacted',
        compactionId: 'compact',
        retainedContext: true
      })
    ]);

    const items = conversationSegments(turn!).flatMap((segment) => segment.items);
    expect(items.map(({ id }) => id)).toEqual([
      'mar-agent-message:anchor',
      'mar-agent-message:tail',
      'mar-agent-compact:compact'
    ]);
    const compact = items[2];
    expect(compact).toMatchObject({ status: 'COMPLETED', startedAt: 4_000, completedAt: 4_000 });
    expect(compact?.payload).toEqual({
      phase: 'COMPLETED',
      summary: null,
      mode: 'BACKGROUND',
      anchorItemId: 'mar-agent-message:anchor',
      retainedContext: true
    });
  });

  it.each([
    ['same-turn', false],
    ['previous-turn', false],
    ['missing', false],
    ['same-turn', true],
    ['private-installed-cut', false],
    ['private-installed-cut', true],
    ['untracked-installed-tool', true]
  ] as const)(
    'projects Compact in the Segment where installation begins (anchor=%s, waits=%s)',
    (anchorScope, waits) => {
      const turnId = 'install-turn';
      const run = { id: 'run', sessionId: session.id } as NodeAgentRun;
      const work = (sequence: number, title: string) =>
        entry({ ...eventBase(sequence, turnId), type: 'thought.recorded', callId: title, title });
      const anchor =
        anchorScope === 'missing'
          ? undefined
          : ({
              kind: 'message',
              id: anchorScope === 'previous-turn' ? 'previous' : 'progress'
            } as const);
      type Cut = Pick<
        Extract<AgentEvent, { type: 'context.compacted' }>,
        'anchor' | 'anchorRecordId'
      >;
      const candidate: Cut = anchor === undefined ? {} : { anchor };
      const installedAnchor: Cut =
        anchorScope === 'private-installed-cut'
          ? { anchorRecordId: 'installed-prefix' }
          : anchorScope === 'untracked-installed-tool'
            ? { anchor: { kind: 'tool', id: 'not-projected' } }
            : candidate;
      const events = [
        entry({ ...eventBase(2, turnId), type: 'execution.started', mode: 'run' }),
        work(3, 'prefix'),
        entry({
          ...eventBase(4, turnId),
          type: 'context.compacting',
          compactionId: 'compact',
          async: true,
          stage: 'GENERATING',
          ...candidate
        }),
        entry({
          ...eventBase(5, turnId),
          type: 'context.compacting',
          compactionId: 'compact',
          async: !waits,
          stage: waits ? 'WAITING' : 'READY'
        }),
        message(6, turnId, 'progress', 'Progress reply'),
        work(7, 'install-work'),
        entry({
          ...eventBase(8, turnId),
          type: 'context.compacted',
          compactionId: 'compact',
          async: true,
          ...installedAnchor
        }),
        work(9, 'later-work')
      ];
      const input: AgentSessionHistoryEntry = {
        kind: 'user',
        sequence: 1,
        timestamp: new Date(1_000).toISOString(),
        sessionId: session.id,
        executionId: `execution-${turnId}`,
        turnId,
        clientMessageId: 'same-segment-prefix',
        text: 'Continue working'
      };
      const [previous, history] = projectMarAgentHistory(session, [
        message(0, 'previous-turn', 'previous', 'Previous reply'),
        input,
        ...events
      ]);
      expect(previous?.items.map(({ kind }) => kind)).toEqual(['assistant_message']);
      const user = history!.items.find(({ kind }) => kind === 'user_message')!;
      let live: NodeConversationTurn = {
        ...history!,
        runId: run.id,
        status: 'RUNNING',
        items: [{ ...user, runId: run.id }]
      };
      const normalizer = new MarAgentConversationNormalizer();
      normalizer.normalize(message(0, 'previous-turn', 'previous', 'Previous reply').event);
      for (const { event } of events) {
        for (const projected of normalizer.normalize(event, { publicItemIdPrefix: run.id })) {
          live = projectConversationEvent(
            live,
            run,
            {
              runId: run.id,
              eventType: 'conversation.item',
              sequence: event.sequence,
              createdAt: Date.parse(event.timestamp),
              payload: projected
            },
            false
          );
        }
        if (event.sequence === 4 || event.sequence === 5)
          expect(live.items.filter(({ kind }) => kind === 'context_compaction')).toHaveLength(
            event.sequence === 5 && waits ? 1 : 0
          );
      }

      const layout = (turn: NodeConversationTurn) =>
        conversationSegments(turn).map(({ id, items }) => ({
          id,
          items: items.map(({ kind, processGroup }) => ({ kind, processGroup }))
        }));
      expect(layout(live)).toEqual(layout(history!));
      const segments = conversationSegments(history!);
      const [before, current] = segments;
      const compaction = segments
        .flatMap(({ items }) => items)
        .filter(({ kind }) => kind === 'context_compaction');
      expect(compaction).toHaveLength(1);
      expect(compaction[0]).toMatchObject({
        status: 'COMPLETED',
        startedAt: waits ? 5_000 : 8_000,
        completedAt: 8_000
      });
      expect(before?.items.map(({ kind }) => kind)).toEqual([
        'user_message',
        'reasoning',
        ...(waits ? ['context_compaction'] : []),
        'assistant_message'
      ]);
      expect(current?.items.map(({ kind }) => kind)).toEqual([
        'reasoning',
        ...(waits ? [] : ['context_compaction']),
        'reasoning'
      ]);
      expect(current?.items[0]?.processGroup).toMatchObject({ isStart: true });
      expect(compaction[0]?.processGroup).toBeUndefined();
      const anchorId =
        installedAnchor.anchor?.kind === 'message'
          ? `mar-agent-message:${installedAnchor.anchor.id}`
          : undefined;
      const liveCompact = live.items.find(({ kind }) => kind === 'context_compaction');
      expect(compaction[0]?.payload).toMatchObject({
        mode: waits ? 'BLOCKING' : 'BACKGROUND',
        trigger: 'AUTOMATIC',
        ...(anchorId && { anchorItemId: anchorId })
      });
      if (anchorId !== undefined)
        expect(liveCompact?.payload).toMatchObject({ anchorItemId: `${run.id}:${anchorId}` });
      else {
        expect(compaction[0]?.payload).not.toHaveProperty('anchorItemId');
        expect(liveCompact?.payload).not.toHaveProperty('anchorItemId');
      }
    }
  );

  it('restores the explicit Compact command origin only for its own execution', () => {
    const [manual, unknown] = projectMarAgentHistory(session, [
      entry({ ...eventBase(1, 'manual'), type: 'execution.started', mode: 'compact' }),
      entry({ ...eventBase(2, 'manual'), type: 'context.compacted', compactionId: 'manual' }),
      entry({ ...eventBase(3, 'unknown'), type: 'context.compacted', compactionId: 'unknown' })
    ]);
    expect(manual?.items[0]?.payload).toMatchObject({ trigger: 'MANUAL' });
    expect(unknown?.items[0]?.payload).not.toHaveProperty('trigger');
  });

  it('publishes a reused candidate only in the Turn where it installs', () => {
    const [prepared, installed] = projectMarAgentHistory(session, [
      entry({ ...eventBase(1, 'prepare'), type: 'execution.started', mode: 'run' }),
      message(2, 'prepare', 'anchor', 'Prepare a candidate in the background'),
      entry({
        ...eventBase(3, 'prepare'),
        type: 'context.compacting',
        compactionId: 'reused',
        stage: 'READY',
        async: true,
        anchor: { kind: 'message', id: 'anchor' }
      }),
      entry({ ...eventBase(4, 'install'), type: 'execution.started', mode: 'run' }),
      entry({
        ...eventBase(5, 'install'),
        type: 'context.compacted',
        compactionId: 'reused',
        async: true
      })
    ]);
    expect(prepared?.items.map(({ kind }) => kind)).toEqual(['assistant_message']);
    expect(installed?.items).toMatchObject([
      { kind: 'context_compaction', status: 'COMPLETED', startedAt: 5_000 }
    ]);
    expect(installed?.items[0]?.payload).not.toHaveProperty('anchorItemId');
  });
});

function message(
  sequence: number,
  turnId: string,
  itemId: string,
  text: string
): Extract<AgentSessionHistoryEntry, { kind: 'event' }> {
  return entry({
    ...eventBase(sequence, turnId),
    type: 'message.completed',
    itemId,
    phase: 'commentary',
    modelId: 'model',
    modelName: 'Model',
    text
  });
}

function eventBase(sequence: number, turnId: string) {
  return {
    eventId: `event-${sequence}`,
    sequence,
    timestamp: new Date(sequence * 1_000).toISOString(),
    sessionId: session.id,
    executionId: `execution-${turnId}`,
    turnId
  };
}

function entry(event: AgentEvent): Extract<AgentSessionHistoryEntry, { kind: 'event' }> {
  return { kind: 'event', sequence: event.sequence, event };
}
