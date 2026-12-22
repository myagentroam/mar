import { describe, expect, it, vi } from 'vitest';
import { watch } from 'vue';
import {
  createConversationProjectionService,
  createConversationProjectionState,
  liveReplyAppend,
  type ConversationWindow
} from '../../src/service/conversation-projection-service.js';
import type { ConversationTurn } from '../../src/model/workbench.js';
import {
  limitConversationHistory,
  MAX_CONVERSATION_ITEM_TEXT_CHARACTERS
} from '../../src/util/conversation-history.js';
import { conversationDisplayItems } from '../../src/util/conversation-presentation.js';

function turn(status = 'RUNNING'): ConversationTurn {
  return {
    id: 'turn-1',
    sessionId: 'session-1',
    runId: 'run-1',
    status,
    items: []
  };
}

function state(initial: ConversationTurn[] = [turn()], onRecentWindowOverflow = vi.fn()) {
  const turns = { value: initial };
  const nextCursor = { value: null as string | null };
  const controller = createConversationProjectionService({
    currentWindow: () => ({ turns: turns.value, nextCursor: nextCursor.value }),
    publishWindow: (page) => {
      turns.value = [...page.turns];
      nextCursor.value = page.nextCursor;
    },
    onRecentWindowOverflow,
    limitHistory: (values) => [...values]
  });
  return { turns, nextCursor, controller };
}

describe('Web Conversation Projection State', () => {
  it('repairs missing Turns between history anchors without reverting live replies', () => {
    const first = turn('SUCCEEDED');
    const missing = {
      ...first,
      id: 'turn-2',
      runId: 'run-2',
      items: [
        {
          id: 'final',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: 'Recovered' }
        }
      ]
    };
    const active = { ...turn(), id: 'turn-3', runId: 'run-3' };
    const { controller, turns, nextCursor } = state([first, active]);
    controller.mergeTextDelta(active.runId, { itemId: 'answer', text: 'Live' }, 10);
    controller.repairRecentCursor({
      turns: [first, missing, { ...active, status: 'INTERRUPTED' }],
      nextCursor: 'older'
    });
    controller.flushPendingTextDeltas();
    expect(turns.value).toMatchObject([
      first,
      missing,
      {
        id: active.id,
        status: 'RUNNING',
        items: [{ payload: { text: 'Live' } }]
      }
    ]);
    expect(nextCursor.value).toBe('older');
  });

  it('projects the same work, streaming text and final Item for Segment and full-Turn streams', () => {
    const segment = state([]);
    const full = state([]);
    const owner = { sessionId: 'session-1', turnId: 'turn-1', runId: 'run-1' };
    const location = { turnId: owner.turnId, segmentId: 'segment-1', segmentIndex: 0 };
    segment.controller.mergeLiveSegments(
      [{ ...turn(), ...location, id: location.segmentId }],
      1,
      false
    );
    const work = {
      itemId: 'work',
      kind: 'reasoning',
      status: 'COMPLETED',
      processGroup: { id: 'group', isStart: true },
      payload: { representation: 'summary', sections: [{ index: 0, text: 'Checking' }] }
    };
    const delta = { itemId: 'reply', text: 'Partial' };
    const final = {
      itemId: 'reply',
      kind: 'assistant_message',
      status: 'COMPLETED',
      payload: { text: 'Complete' }
    };
    const at = (sequence: number) => ({ ...owner, sequence, createdAt: sequence });
    expect(segment.controller.mergeItem(owner.runId, { ...location, ...work }, 2, 2)).toBe(true);
    expect(full.controller.applyTurnEvent(at(2), { item: work })).toBe(true);
    expect(segment.controller.mergeTextDelta(owner.runId, { ...location, ...delta }, 3, 3)).toBe(
      true
    );
    expect(full.controller.applyTurnEvent(at(3), { delta })).toBe(true);
    for (const stream of [segment, full]) {
      stream.controller.flushPendingTextDeltas();
      const reply = stream.turns.value[0]!.items[1]!;
      expect(liveReplyAppend(reply)?.text).toBe(delta.text);
      expect(liveReplyAppend(structuredClone(reply))).toBeUndefined();
    }
    expect(segment.controller.mergeItem(owner.runId, { ...location, ...final }, 4, 4)).toBe(true);
    expect(full.controller.applyTurnEvent(at(4), { item: final })).toBe(true);
    expect(liveReplyAppend(full.turns.value[0]!.items[1]!)).toBeUndefined();
    segment.controller.syncRunStatus(owner.runId, 'SUCCEEDED');
    full.controller.applyTurnEvent(at(5), { status: 'SUCCEEDED' });
    expect(full.turns.value[0]?.items).toEqual(segment.turns.value[0]?.items);
    expect(full.turns.value[0]?.items).toMatchObject([
      { processGroup: work.processGroup },
      { payload: final.payload }
    ]);
    expect(full.controller.applyTurnEvent(at(6), { status: 'RUNNING' })).toBe(false);
    expect(full.turns.value[0]?.status).toBe('SUCCEEDED');
  });

  it('publishes restored Segments and their cursor as one observation', () => {
    const { turns, nextCursor, projection } = createConversationProjectionState({
      onRecentWindowOverflow: vi.fn(),
      limitHistory: (values) => [...values]
    });
    const observed: unknown[] = [];
    const stop = watch(
      () => [turns.value[0]?.id, nextCursor.value],
      (value) => observed.push(value),
      { flush: 'sync' }
    );
    projection.restoreWindow([turn()], 'before-turn-1');
    expect(observed).toEqual([['turn-1', 'before-turn-1']]);
    stop();
  });

  it('does not reserialize completed exec output when only the live tail Item changes', () => {
    const readOutput = vi.fn(() => 'retained output '.repeat(2_000));
    const completedItems = Array.from({ length: 40 }, (_, index) => ({
      id: `exec-${index}`,
      kind: 'tool_call',
      status: 'COMPLETED',
      payload: {
        toolName: 'exec',
        output: {
          blocks: [
            {
              channel: 'STDOUT',
              get text() {
                return readOutput();
              }
            }
          ]
        }
      }
    }));
    const cached = limitConversationHistory([
      {
        ...turn(),
        items: [
          ...completedItems,
          { id: 'live-exec', kind: 'tool_call', status: 'IN_PROGRESS', payload: {} }
        ]
      }
    ]);
    const { turns, projection } = createConversationProjectionState({
      limitHistory: limitConversationHistory,
      onRecentWindowOverflow: vi.fn()
    });
    projection.restoreWindow(cached, 'older');
    readOutput.mockClear();

    for (let sequence = 1; sequence <= 3; sequence += 1) {
      expect(
        projection.mergeItem(
          'run-1',
          {
            itemId: 'live-exec',
            kind: 'tool_call',
            status: 'IN_PROGRESS',
            payload: { output: { blocks: [{ channel: 'STDOUT', text: `poll ${sequence}` }] } }
          },
          sequence
        )
      ).toBe(true);
    }

    expect(readOutput).not.toHaveBeenCalled();
    expect(turns.value[0]?.items).toHaveLength(41);
    expect(turns.value[0]?.items[0]).toBe(cached[0]?.items[0]);
    expect(turns.value[0]?.items.at(-1)?.payload).toEqual({
      output: { blocks: [{ channel: 'STDOUT', text: 'poll 3' }] }
    });
    expect(cached[0]?.items.at(-1)?.payload).toEqual({});
  });

  it('reuses bounded history on Workspace restore without traversing its payload again', () => {
    const readPayload = vi.fn(() => 'Retained history text');
    const current = {
      ...turn(),
      items: [
        {
          id: 'assistant',
          kind: 'assistant_message',
          status: 'RUNNING',
          payload: {
            get text() {
              return readPayload();
            }
          }
        }
      ]
    } satisfies ConversationTurn;
    const cached = limitConversationHistory([current]);
    const { turns, projection } = createConversationProjectionState({
      limitHistory: limitConversationHistory,
      onRecentWindowOverflow: vi.fn()
    });
    readPayload.mockClear();
    projection.restoreWindow(cached, 'older');
    expect(limitConversationHistory(turns.value)).toEqual(cached);
    expect(readPayload).not.toHaveBeenCalled();
    expect(turns.value[0]).toBe(cached[0]);
  });

  it('publishes streamed replacements while preserving a restored immutable cache', () => {
    const cached = [
      {
        ...turn(),
        items: [
          {
            id: 'assistant',
            kind: 'assistant_message',
            status: 'RUNNING',
            payload: { text: 'First' }
          }
        ]
      }
    ];
    const { turns, projection } = createConversationProjectionState({
      limitHistory: limitConversationHistory,
      onRecentWindowOverflow: vi.fn()
    });
    projection.restoreWindow(cached, null);
    const published = vi.fn();
    const stop = watch(turns, published, { flush: 'sync' });
    try {
      projection.mergeTextDelta('run-1', { itemId: 'assistant', text: ' second' }, 1);
      projection.flushPendingTextDeltas();
      expect(published).toHaveBeenCalledOnce();
      expect(turns.value[0]?.items[0]?.payload).toEqual({
        text: 'First second',
        format: 'markdown',
        model: null
      });
      expect(cached[0]?.items[0]?.payload).toEqual({ text: 'First' });
    } finally {
      stop();
    }
  });

  it('keeps an expanded history window when a handoff fills an older prefix rather than appending a live Segment', () => {
    const segments = Array.from({ length: 36 }, (_, index) => ({
      ...turn('SUCCEEDED'),
      id: `segment-${index}`,
      turnId: 'turn-1',
      segmentIndex: index
    }));
    const overflow = vi.fn();
    const { turns, nextCursor, controller } = state(segments.slice(6), overflow);
    nextCursor.value = 'before-segment-6';
    const rewind = { before: null, after: 'native-turn-1' };
    controller.mergeLatest({
      turns: segments.map((segment) => ({ ...segment, rewind })),
      nextCursor: null,
      snapshotSequence: 1
    });
    expect(turns.value.map((segment) => segment.id)).toEqual(segments.map((segment) => segment.id));
    expect(turns.value.every((segment) => segment.rewind === rewind)).toBe(true);
    expect(nextCursor.value).toBeNull();
    expect(overflow).not.toHaveBeenCalled();
    controller.mergeLatest({
      turns: [{ ...segments.at(-1)!, id: 'segment-36', segmentIndex: 36 }],
      nextCursor: null,
      snapshotSequence: 2
    });
    expect(turns.value).toHaveLength(15);
    expect(turns.value.at(-1)?.id).toBe('segment-36');
    expect(nextCursor.value).toBeNull();
    expect(overflow).toHaveBeenCalledOnce();
  });

  it('Flushes the previous Segment before admitting a new Segment in the same frame', () => {
    const { turns, controller } = state([
      { ...turn(), id: 'turn-1:segment:0', turnId: 'turn-1', segmentIndex: 0 }
    ]);
    controller.mergeTextDelta(
      'run-1',
      {
        turnId: 'turn-1',
        segmentId: 'turn-1:segment:0',
        segmentIndex: 0,
        itemId: 'first',
        text: 'Previous tail'
      },
      1
    );
    controller.mergeTextDelta(
      'run-1',
      {
        turnId: 'turn-1',
        segmentId: 'turn-1:segment:1',
        segmentIndex: 1,
        itemId: 'second',
        text: 'Next reply'
      },
      2
    );
    controller.flushPendingTextDeltas();
    expect(turns.value.map((entry) => entry.items[0]?.payload)).toEqual([
      expect.objectContaining({ text: 'Previous tail' }),
      expect.objectContaining({ text: 'Next reply' })
    ]);
  });

  it('Routes continuous Run deltas to the newest Turn rather than an older higher Segment', () => {
    const { turns, controller } = state([
      { ...turn('SUCCEEDED'), id: 'old:segment:3', turnId: 'old', segmentIndex: 3 },
      { ...turn(), id: 'new:segment:0', turnId: 'new', segmentIndex: 0 }
    ]);
    controller.mergeTextDelta('run-1', { itemId: 'reply', text: 'New reply' }, 10);
    controller.flushPendingTextDeltas();
    expect(turns.value[0]?.items).toEqual([]);
    expect(turns.value[1]?.items[0]?.payload).toMatchObject({ text: 'New reply' });
  });

  it('Updates an earlier Turn in place without moving it past a newer user message', () => {
    const old = { ...turn('SUCCEEDED'), id: 'old:segment:3', turnId: 'old', segmentIndex: 3 };
    const current = { ...turn(), id: 'new:segment:0', turnId: 'new', segmentIndex: 0 };
    const { turns, controller } = state([old, current]);
    controller.mergeLatest({
      turns: [
        {
          ...old,
          items: [
            {
              id: 'old-reply',
              kind: 'assistant_message',
              status: 'COMPLETED',
              payload: { text: 'Final' }
            }
          ]
        }
      ],
      nextCursor: null,
      snapshotSequence: 10
    });
    expect(turns.value.map((entry) => entry.id)).toEqual([old.id, current.id]);
    expect(turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'Final' });
  });

  it('Does not append an older history window after a newer live Turn', () => {
    const current = { ...turn(), id: 'new:segment:0', turnId: 'new', segmentIndex: 0 };
    const { turns, controller } = state([current]);
    controller.markLive(current, 12);

    expect(
      controller.mergeLatest({
        turns: [{ ...turn('SUCCEEDED'), id: 'old:segment:0', turnId: 'old', segmentIndex: 0 }],
        nextCursor: null,
        snapshotSequence: 11
      })
    ).toBe(false);
    expect(turns.value.map((entry) => entry.id)).toEqual([current.id]);
  });

  it('Places older history before the live Turn when a Runtime overlay hydrates the window', () => {
    const old = { ...turn('SUCCEEDED'), id: 'old:segment:0', turnId: 'old', segmentIndex: 0 };
    const current = { ...turn(), id: 'new:segment:0', turnId: 'new', segmentIndex: 0 };
    const { turns, controller } = state([current]);
    controller.markLive(current, 10);

    controller.mergeLatest({
      source: 'runtime',
      turns: [old, current],
      nextCursor: null,
      snapshotSequence: 12
    });
    expect(turns.value.map((entry) => entry.id)).toEqual([old.id, current.id]);
  });

  it('Uses explicit delta identity and creates its Segment within the owning Turn', () => {
    const { turns, controller } = state([
      { ...turn(), id: 'old:segment:0', turnId: 'old', segmentIndex: 0 },
      { ...turn(), id: 'new:segment:0', turnId: 'new', segmentIndex: 0 }
    ]);
    controller.mergeTextDelta(
      'run-1',
      {
        turnId: 'old',
        segmentId: 'old:segment:1',
        segmentIndex: 1,
        itemId: 'reply',
        text: 'Old turn reply'
      },
      10
    );
    controller.flushPendingTextDeltas();
    expect(turns.value.map((entry) => entry.id)).toEqual([
      'old:segment:0',
      'old:segment:1',
      'new:segment:0'
    ]);
    expect(turns.value[1]?.turnId).toBe('old');
    expect(turns.value[1]?.items[0]?.payload).toMatchObject({ text: 'Old turn reply' });
    expect(turns.value[2]?.items).toEqual([]);
  });

  it('Rebases queued deltas and sequence guards at an authoritative snapshot', () => {
    const { turns, controller } = state();
    controller.mergeTextDelta('run-1', { itemId: 'reply', text: 'Covered' }, 5);
    controller.replaceAuthoritative({
      turns: [
        {
          ...turn(),
          items: [
            {
              id: 'reply',
              kind: 'assistant_message',
              status: 'IN_PROGRESS',
              payload: { text: 'Covered' }
            }
          ]
        }
      ],
      nextCursor: null,
      snapshotSequence: 5
    });
    controller.flushPendingTextDeltas();
    expect(turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'Covered' });
    expect(controller.mergeTextDelta('run-1', { itemId: 'reply', text: 'Duplicate' }, 5)).toBe(
      false
    );
    controller.mergeTextDelta('run-1', { itemId: 'reply', text: ' newer' }, 7);
    controller.replaceAuthoritative({
      turns: [
        {
          ...turn(),
          items: [
            {
              id: 'reply',
              kind: 'assistant_message',
              status: 'IN_PROGRESS',
              payload: { text: 'Covered' }
            }
          ]
        }
      ],
      nextCursor: null,
      snapshotSequence: 6
    });
    controller.flushPendingTextDeltas();
    expect(turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'Covered newer' });
  });

  it('keeps a frame batch intact when it makes an authoritative snapshot stale', () => {
    const { turns, controller } = state();
    controller.mergeTextDelta('run-1', { itemId: 'reply', text: 'Covered' }, 5);
    controller.mergeTextDelta('run-1', { itemId: 'reply', text: ' newer' }, 7);
    expect(
      controller.replaceAuthoritative({
        turns: [
          {
            ...turn(),
            items: [
              {
                id: 'reply',
                kind: 'assistant_message',
                status: 'IN_PROGRESS',
                payload: { text: 'Covered' }
              }
            ]
          }
        ],
        nextCursor: null,
        snapshotSequence: 6
      })
    ).toBe(false);
    controller.flushPendingTextDeltas();
    expect(turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'Covered newer' });
  });

  it('Does not infer a missing Turn identity from a Segment ID string', () => {
    const { turns, controller } = state([
      { ...turn(), id: 'turn-1:segment:0', turnId: 'turn-1', segmentIndex: 0 }
    ]);
    expect(
      controller.mergeTextDelta(
        'run-1',
        {
          segmentId: 'turn-1:segment:1',
          segmentIndex: 1,
          itemId: 'reply',
          text: 'Unknown'
        },
        10
      )
    ).toBe(false);
    controller.flushPendingTextDeltas();
    expect(turns.value).toHaveLength(1);
    expect(turns.value[0]?.items).toEqual([]);
  });

  it('Clears pending deltas and old sequence guards when restoring a cached selection', () => {
    const { turns, controller } = state();
    controller.mergeTextDelta('run-1', { itemId: 'reply', text: 'Old' }, 100);
    controller.flushPendingTextDeltas();
    controller.mergeTextDelta('run-1', { itemId: 'reply', text: ' stale' }, 101);
    turns.value = [turn()];
    controller.restore(turns.value);
    controller.mergeTextDelta('run-1', { itemId: 'reply', text: 'Fresh' }, 1);
    controller.flushPendingTextDeltas();
    expect(turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'Fresh' });
  });

  it('Keeps multiple Turns from the same continuous Run distinct instead of collapsing them by runId', () => {
    const { turns, controller } = state([]);
    controller.mergeLatest({
      turns: [
        {
          ...turn('SUCCEEDED'),
          id: 'turn-first',
          items: [
            {
              id: 'user-first',
              kind: 'user_message',
              status: 'COMPLETED',
              payload: { clientMessageId: 'message-first', text: 'First message' }
            }
          ]
        },
        {
          ...turn('RUNNING'),
          id: 'turn-second',
          items: [
            {
              id: 'user-second',
              kind: 'user_message',
              status: 'COMPLETED',
              payload: { clientMessageId: 'message-second', text: 'Second message' }
            }
          ]
        }
      ],
      nextCursor: null,
      snapshotSequence: 2,
      source: 'runtime',
      readAt: 2,
      latestVisibleAt: 2
    });

    expect(turns.value.map((candidate) => candidate.id)).toEqual(['turn-first', 'turn-second']);
  });

  it('Buffers recent Segments through 30, then shrinks to 15 and requests one cursor reconstruction', () => {
    const initial = Array.from({ length: 15 }, (_, index) => ({
      ...turn('SUCCEEDED'),
      id: `turn-${index + 1}`,
      runId: `run-${index + 1}`,
      startedAt: index + 1
    }));
    const overflow = vi.fn();
    const { turns, nextCursor, controller } = state(initial, overflow);
    nextCursor.value = 'older';

    controller.mergeLatest({
      turns: [{ ...turn(), id: 'turn-16', runId: 'run-16', startedAt: 16 }],
      nextCursor: 'before-turn-16',
      snapshotSequence: 16
    });
    controller.mergeTextDelta('run-16', { text: 'Continue output' }, 17);
    controller.flushPendingTextDeltas();

    expect(turns.value).toHaveLength(16);
    expect(nextCursor.value).toBe('older');
    expect(overflow).not.toHaveBeenCalled();

    controller.mergeLatest({
      turns: Array.from({ length: 15 }, (_, index) => ({
        ...turn(),
        id: `turn-${index + 17}`,
        runId: `run-${index + 17}`,
        startedAt: index + 17
      })),
      nextCursor: 'older',
      snapshotSequence: 32
    });

    expect(turns.value).toHaveLength(15);
    expect(turns.value[0]?.id).toBe('turn-17');
    expect(turns.value.at(-1)?.id).toBe('turn-31');
    expect(nextCursor.value).toBeNull();
    expect(overflow).toHaveBeenCalledOnce();
  });

  it('Replaces temporary extended history with the latest window and Node cursor', () => {
    const { turns, nextCursor, controller } = state(
      Array.from({ length: 40 }, (_, index) => ({
        ...turn('SUCCEEDED'),
        id: `old-${index + 1}`,
        runId: `old-run-${index + 1}`
      }))
    );

    controller.replaceRecent({
      source: 'official',
      turns: Array.from({ length: 15 }, (_, index) => ({
        ...turn('SUCCEEDED'),
        id: `recent-${index + 1}`,
        runId: `recent-run-${index + 1}`
      })),
      nextCursor: 'before-recent-1',
      snapshotSequence: 50
    });

    expect(turns.value).toHaveLength(15);
    expect(turns.value[0]?.id).toBe('recent-1');
    expect(nextCursor.value).toBe('before-recent-1');
  });

  it('Rejects a late recent-window response from overwriting newer live history and its cursor', () => {
    const current = { ...turn('SUCCEEDED'), completedAt: 100 };
    const { turns, nextCursor, controller } = state([current]);
    nextCursor.value = 'current-cursor';
    controller.restore(turns.value);
    controller.markLive(current, 100);

    expect(
      controller.replaceRecent({
        source: 'official',
        latestVisibleAt: 50,
        turns: [{ ...current, id: 'stale', runId: 'stale-run', completedAt: 50 }],
        nextCursor: 'stale-cursor',
        snapshotSequence: 50
      })
    ).toBe(false);
    expect(turns.value).toEqual([current]);
    expect(nextCursor.value).toBe('current-cursor');

    const replaceCached = vi.fn();
    controller.onWindowCommit(replaceCached);
    const authoritative = {
      source: 'official' as const,
      latestVisibleAt: 50,
      turns: [{ ...current, id: 'authoritative', runId: null, completedAt: 50 }],
      nextCursor: 'authoritative-cursor'
    };
    expect(controller.applySnapshot(authoritative, 'initial')).toEqual({
      accepted: true,
      changed: true
    });
    expect(replaceCached).toHaveBeenCalledExactlyOnceWith({
      turns: authoritative.turns,
      nextCursor: authoritative.nextCursor
    });
    expect(turns.value.map((value) => value.id)).toEqual(['authoritative']);
    expect(nextCursor.value).toBe('authoritative-cursor');
  });

  it('Keeps both the visible window and its cache when an initial arrives behind live events', () => {
    const live = { ...turn(), id: 'live:segment:0', turnId: 'live', segmentIndex: 0 };
    const { turns, nextCursor, controller } = state([live]);
    nextCursor.value = 'live-cursor';
    controller.markLive(live, 12);
    const replaceCached = vi.fn();
    controller.onWindowCommit(replaceCached);
    expect(
      controller.applySnapshot(
        {
          turns: [{ ...turn('SUCCEEDED'), id: 'old:segment:0' }],
          nextCursor: 'old-cursor',
          snapshotSequence: 11
        },
        'initial'
      )
    ).toEqual({ accepted: false, changed: false });
    expect(turns.value.map((entry) => entry.id)).toEqual([live.id]);
    expect(nextCursor.value).toBe('live-cursor');
    expect(replaceCached).not.toHaveBeenCalled();
  });

  it('rejects a recent window that predates text still waiting for its render frame', () => {
    const old = { ...turn('SUCCEEDED'), id: 'old', runId: 'old-run', segmentIndex: 0 };
    const live = { ...turn(), segmentIndex: 0 };
    const { turns, nextCursor, projection } = createConversationProjectionState({
      onRecentWindowOverflow: vi.fn(),
      limitHistory: (values) => [...values],
      scheduleTextDeltaFlush: () => () => undefined
    });
    projection.restoreWindow([old, live], 'before-old');
    projection.markLive(live, 10);
    const commit = vi.fn();
    projection.onWindowCommit(commit);
    expect(projection.mergeTextDelta('run-1', { itemId: 'reply', text: 'New reply' }, 12)).toBe(
      true
    );

    expect(
      projection.replaceRecent({
        turns: [old],
        nextCursor: 'stale-cursor',
        snapshotSequence: 11
      })
    ).toBe(false);
    expect(turns.value.map(({ id }) => id)).toEqual([old.id, live.id]);
    expect(turns.value[1]?.items[0]?.payload).toMatchObject({ text: 'New reply' });
    expect(nextCursor.value).toBe('before-old');
    expect(commit).toHaveBeenCalledExactlyOnceWith({
      turns: turns.value,
      nextCursor: 'before-old'
    });
  });

  it('discards buffered text on a history reset even if its sequence is higher', () => {
    const live = { ...turn(), segmentIndex: 0 };
    const { turns, projection } = createConversationProjectionState({
      onRecentWindowOverflow: vi.fn(),
      limitHistory: (values) => [...values],
      scheduleTextDeltaFlush: () => () => undefined
    });
    projection.restoreWindow([live], null);
    const commit = vi.fn();
    projection.onWindowCommit(commit);
    expect(projection.mergeTextDelta('run-1', { itemId: 'reply', text: 'Old reply' }, 12)).toBe(
      true
    );

    projection.applySnapshot(
      { turns: [live], nextCursor: 'reset-cursor', snapshotSequence: 2 },
      'reset'
    );
    projection.flushPendingTextDeltas();
    expect(turns.value).toEqual([live]);
    expect(commit).toHaveBeenCalledExactlyOnceWith({ turns: [live], nextCursor: 'reset-cursor' });
  });

  it('applies late complete frames to loaded uncovered Segments but not to unread history', () => {
    const current = { ...turn(), segmentIndex: 0 };
    const older = { ...current, id: 'older', runId: 'older-run' };
    const { controller, turns } = state([older, current]);
    controller.markLive(current, 12);

    expect(
      controller.mergeLiveSegments(
        [
          { ...older, status: 'SUCCEEDED' },
          { ...older, id: 'unread' }
        ],
        11,
        false
      )
    ).toBe(true);
    expect(turns.value.map(({ id, status }) => [id, status])).toEqual([
      [older.id, 'SUCCEEDED'],
      [current.id, current.status]
    ]);
  });

  it('accepts a Node snapshot moving one Compact from its wait Segment to installation', () => {
    const prefix = {
      id: 'prefix',
      kind: 'tool_call',
      status: 'COMPLETED',
      payload: { toolName: 'read' },
      processGroup: { id: 'work', isStart: true as const }
    };
    const wait = {
      id: 'compact',
      kind: 'context_compaction',
      status: 'IN_PROGRESS',
      payload: { phase: 'STARTED', mode: 'BLOCKING', stage: 'WAITING' }
    };
    const during = { ...prefix, id: 'during', processGroup: { id: 'work' } };
    const installed = {
      ...wait,
      status: 'COMPLETED',
      payload: { phase: 'COMPLETED', mode: 'BACKGROUND', anchorItemId: prefix.id }
    };
    const first = { ...turn(), turnId: 'logical-turn', segmentIndex: 0, items: [prefix, wait] };
    const second = { ...first, id: 'second', segmentIndex: 1, items: [during] };
    const { controller, turns } = state([first, second]);
    controller.markLive(second, 12);
    expect(
      controller.mergeLiveSegments(
        [
          { ...first, items: [prefix] },
          { ...second, items: [during, installed] }
        ],
        13,
        false
      )
    ).toBe(true);
    expect(turns.value.map(({ items }) => items)).toEqual([[prefix], [during, installed]]);
  });

  it('does not replay covered bodies or insert unread history at the snapshot sequence', () => {
    const recent = { ...turn('SUCCEEDED'), id: 'recent', turnId: 'recent-turn', segmentIndex: 0 };
    const older: ConversationTurn = {
      ...recent,
      id: 'older',
      turnId: 'older-turn',
      status: 'RUNNING'
    };
    const unread = { ...older, id: 'unread', turnId: 'unread-turn' };
    const { controller, turns, nextCursor } = state([older, recent]);
    nextCursor.value = 'before-older';
    controller.applySnapshot(
      { turns: [recent], nextCursor: 'before-recent', snapshotSequence: 12 },
      'initial'
    );

    controller.mergeLiveSegments(
      [unread, { ...older, status: 'SUCCEEDED' }, { ...recent, status: 'RUNNING' }],
      12,
      false
    );

    expect(turns.value.map(({ id, status }) => [id, status])).toEqual([
      ['older', 'SUCCEEDED'],
      ['recent', 'SUCCEEDED']
    ]);
    expect(nextCursor.value).toBe('before-older');

    const newest = { ...older, id: 'newest', turnId: 'newest-turn' };
    expect(controller.mergeLiveSegments([newest], 13, false)).toBe(true);
    expect(turns.value.map(({ id }) => id)).toEqual(['older', 'recent', 'newest']);
    expect(nextCursor.value).toBe('before-older');
  });

  it.each(['item', 'delta'] as const)(
    'allows a replayed %s to patch a loaded Segment but not create a missing one',
    (type) => {
      const older = { ...turn(), id: 'old:segment:0', turnId: 'old', segmentIndex: 0 };
      const recent = { ...turn(), id: 'new:segment:0', turnId: 'new', segmentIndex: 0 };
      const { controller, turns, nextCursor } = state([older, recent]);
      nextCursor.value = 'before-old';
      controller.applySnapshot(
        { turns: [recent], nextCursor: 'before-new', snapshotSequence: 12 },
        'initial'
      );
      const apply = (index: number, sequence: number) => {
        const target = {
          turnId: 'old',
          segmentId: `old:segment:${index}`,
          segmentIndex: index,
          itemId: `reply-${index}`
        };
        return type === 'item'
          ? controller.mergeItem(
              'run-1',
              {
                ...target,
                kind: 'assistant_message',
                status: 'IN_PROGRESS',
                payload: { text: 'Reply' }
              },
              sequence
            )
          : controller.mergeTextDelta('run-1', { ...target, text: 'Reply' }, sequence);
      };

      expect(apply(0, 11)).toBe(true);
      expect(apply(1, 12)).toBe(false);
      controller.flushPendingTextDeltas();
      expect(turns.value.map(({ id }) => id)).toEqual([older.id, recent.id]);
      expect(turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'Reply' });
      expect(nextCursor.value).toBe('before-old');

      expect(apply(1, 13)).toBe(true);
      controller.flushPendingTextDeltas();
      expect(turns.value.map(({ id }) => id)).toEqual([older.id, 'old:segment:1', recent.id]);
    }
  );

  it('keeps an idle send and streamed Agent reply when a later Watch snapshot covers only older history', () => {
    const previous = { ...turn('SUCCEEDED'), id: 'previous', runId: 'previous-run' };
    const active = {
      ...turn('RUNNING'),
      id: 'session-1:message:idle-send:segment:0',
      turnId: 'runtime-turn',
      segmentIndex: 0,
      items: [
        {
          id: 'user',
          kind: 'user_message',
          status: 'COMPLETED',
          payload: { clientMessageId: 'idle-send', text: 'Request' }
        },
        {
          id: 'reply',
          kind: 'assistant_message',
          status: 'IN_PROGRESS',
          payload: { text: 'Live answer' }
        }
      ]
    };
    const { turns, controller } = state([previous, active]);
    const replaceCached = vi.fn();
    controller.onWindowCommit(replaceCached);
    controller.applySnapshot(
      { turns: [previous], nextCursor: null, snapshotSequence: 10 },
      'refresh'
    );
    expect(turns.value.map((candidate) => candidate.id)).toEqual([previous.id, active.id]);
    expect(turns.value[1]?.items.map((item) => item.kind)).toEqual([
      'user_message',
      'assistant_message'
    ]);
    expect(replaceCached).not.toHaveBeenCalled();
  });

  it('routes a late live delta by stable Segment ID after native history changes the Turn ID', () => {
    const id = 'message:idle-submission:segment:0';
    const { turns, controller } = state([
      { ...turn('RUNNING'), id, turnId: 'native-turn', runId: null, segmentIndex: 0, items: [] }
    ]);
    expect(
      controller.mergeTextDelta(
        'run-1',
        {
          turnId: 'runtime-turn',
          segmentId: id,
          segmentIndex: 0,
          itemId: 'run-1:reply',
          text: 'Live reply'
        },
        20
      )
    ).toBe(true);
    controller.flushPendingTextDeltas();
    expect(turns.value).toHaveLength(1);
    expect(turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'Live reply' });
    expect(turns.value[0]?.runId).toBe('run-1');
  });

  it('reconciles the latest six Segments in Node order without moving the loaded prefix or its cursor', () => {
    const segment = (index: number): ConversationTurn => ({
      ...turn('SUCCEEDED'),
      id: `turn-${index}:segment:0`,
      turnId: `turn-${index}`,
      segmentIndex: 0,
      startedAt: 1_000 - index
    });
    const cached = [...Array.from({ length: 35 }, (_, index) => segment(index)), segment(40)];
    const overflow = vi.fn();
    const { turns, nextCursor, controller } = state(cached, overflow);
    nextCursor.value = 'cached-prefix-cursor';
    const updated = { ...cached[33]!, rewind: { before: 'turn-32', after: 'turn-33' } };
    const incoming = [segment(42), updated, segment(43), segment(34), segment(44), segment(45)];
    const page = { turns: incoming, nextCursor: 'before-node-page', snapshotSequence: 42 };
    expect(controller.reconcileInitial(page)).toBe(true);
    expect(turns.value.map((value) => value.id)).toEqual(
      [...cached.slice(0, 33), ...incoming].map(({ id }) => id)
    );
    expect(turns.value[0]).toBe(cached[0]);
    expect(turns.value[34]!.rewind).toEqual(updated.rewind);
    expect(turns.value[36]).toBe(cached[34]);
    expect(nextCursor.value).toBe('cached-prefix-cursor');
    expect(overflow).not.toHaveBeenCalled();
    const merged = turns.value;
    expect(controller.reconcileInitial({ ...page, snapshotSequence: 43 })).toBe(false);
    expect(turns.value).toBe(merged);
  });

  it('keeps a confirmed Rewind boundary when initial reconciliation gets a Runtime Segment without it', () => {
    const runtime = {
      ...turn('RUNNING'),
      id: 'turn-1:segment:0',
      turnId: 'turn-1',
      segmentIndex: 0
    };
    const cached = {
      ...runtime,
      status: 'SUCCEEDED',
      rewind: { before: 'native-before', after: 'native-after' }
    };
    const { turns, controller } = state([cached]);
    controller.reconcileInitial({ source: 'runtime', turns: [runtime], nextCursor: null });
    expect(turns.value[0]).toMatchObject({ status: 'RUNNING', rewind: cached.rewind });

    const rewind = { before: 'corrected-before', after: 'native-after' };
    controller.reconcileInitial({
      source: 'native',
      turns: [{ ...cached, rewind }],
      nextCursor: null
    });
    expect(turns.value[0]?.rewind).toEqual(rewind);

    controller.replaceAuthoritative({ turns: [runtime], nextCursor: null });
    expect(turns.value[0]?.rewind).toBeUndefined();
  });

  it.each(['older page', 'live update', 'refresh', 'cursor recovery'] as const)(
    'does not keep a cursor past Segments dropped by the history budget: %s',
    (source) => {
      const { turns, nextCursor, projection } = createConversationProjectionState({
        onRecentWindowOverflow: vi.fn(),
        limitHistory: (values) => values.slice(-2)
      });
      const segment = (id: string) => ({ ...turn('SUCCEEDED'), id });
      if (source === 'older page') {
        projection.restoreWindow([segment('c')], 'before-c');
        projection.mergeOlderPage({ turns: [segment('a'), segment('b')], nextCursor: 'before-a' });
      } else {
        projection.restoreWindow([segment('a'), segment('b'), segment('c')], 'before-a');
        if (source === 'cursor recovery')
          projection.recoverWindow({ turns: [segment('a'), segment('b')], nextCursor: 'before-a' });
        else if (source === 'refresh')
          projection.mergeLatest({ turns: [segment('c')], nextCursor: 'before-c' });
        else
          projection.mergeItem(
            'run-1',
            {
              segmentId: 'c',
              itemId: 'tool',
              kind: 'tool_call',
              status: 'COMPLETED',
              payload: {}
            },
            1
          );
      }
      expect(turns.value.map((value) => value.id)).toEqual(['b', 'c']);
      expect(nextCursor.value).toBeNull();
    }
  );

  it('closes pagination when the window budget cannot retain any of the older page', () => {
    const { turns, nextCursor, projection } = createConversationProjectionState({
      onRecentWindowOverflow: vi.fn(),
      limitHistory: (values) => values.slice(-1)
    });
    const current = turn();
    projection.restoreWindow([current], 'before-current');
    projection.mergeOlderPage({
      turns: [{ ...current, id: 'older' }],
      nextCursor: 'before-older'
    });
    expect(turns.value).toEqual([current]);
    expect(nextCursor.value).toBeNull();
  });

  it('does not treat a shared Segment as covering older Segments of the same Run', () => {
    const earlier = { ...turn(), id: 'turn-1:segment:0', turnId: 'turn-1', segmentIndex: 0 };
    const later = { ...earlier, id: 'turn-1:segment:1', segmentIndex: 1 };
    const { controller, turns } = state([earlier, later]);
    const item = { itemId: 'tool', kind: 'tool_call', status: 'COMPLETED', payload: {} };
    const update = (segment: ConversationTurn, sequence: number) =>
      controller.mergeItem('run-1', { ...item, segmentId: segment.id, turnId: 'turn-1' }, sequence);
    controller.reconcileInitial({
      turns: [later],
      nextCursor: 'before-later',
      snapshotSequence: 20
    });
    expect(update(earlier, 19)).toBe(true);
    expect(update(later, 21)).toBe(true);
    expect(turns.value.map((value) => value.items[0]!.id)).toEqual(['tool', 'tool']);
  });

  it.each(['disjoint', 'empty', 'reset', 'budget'] as const)(
    'replaces the cached window and paging boundary on %s',
    (reason) => {
      const first = { ...turn('SUCCEEDED'), id: 'old:segment:0', segmentIndex: 0 };
      const overlap = { ...first, id: 'old:segment:1', segmentIndex: 1 };
      const latest = { ...first, id: 'new:segment:0' };
      const {
        turns,
        nextCursor,
        projection: controller
      } = createConversationProjectionState({
        onRecentWindowOverflow: vi.fn(),
        limitHistory: (values) => (reason === 'budget' ? values.slice(-2) : [...values])
      });
      controller.restoreWindow([first, overlap], 'old-boundary');
      const page = {
        turns:
          reason === 'empty'
            ? []
            : reason === 'reset'
              ? [overlap]
              : reason === 'budget'
                ? [overlap, latest]
                : [latest],
        nextCursor: reason === 'empty' ? null : 'node-boundary'
      };
      const mode = reason === 'reset' ? 'reset' : 'initial';
      expect(controller.applySnapshot(page, mode)).toEqual({ accepted: true, changed: true });
      expect(turns.value).toEqual(page.turns);
      expect(nextCursor.value).toBe(page.nextCursor);
    }
  );

  it('Keeps Turns ordered from oldest to newest after a live merge', () => {
    const earlier = { ...turn('SUCCEEDED'), startedAt: 10, completedAt: 10 };
    const { turns, controller } = state([earlier]);

    controller.mergeLatest({
      turns: [
        {
          ...turn('SUCCEEDED'),
          id: 'turn-2',
          runId: 'run-2',
          startedAt: 20,
          completedAt: 20
        }
      ],
      nextCursor: null,
      snapshotSequence: 2
    });

    expect(turns.value.map((value) => value.id)).toEqual(['turn-1', 'turn-2']);
  });

  it('Does not let a late active Turn override the final projection of the same Run', () => {
    const terminal = { ...turn('SUCCEEDED'), startedAt: 2, completedAt: 7 };
    const { turns, controller } = state([terminal]);
    controller.markLive(terminal, 12);

    expect(
      controller.mergeLatest({
        turns: [{ ...terminal, status: 'RUNNING', completedAt: null }],
        nextCursor: null,
        snapshotSequence: 11,
        source: 'runtime',
        readAt: 8
      })
    ).toBe(false);
    expect(turns.value).toEqual([terminal]);
  });

  it('Merges live text deltas into the assistant item of the current Run', () => {
    const { turns, controller } = state();
    const receivedAt = Date.now();
    expect(controller.mergeTextDelta('run-1', { text: 'First ' }, 2)).toBe(true);
    expect(controller.mergeTextDelta('run-1', { text: 'second part' }, 3)).toBe(true);
    controller.flushPendingTextDeltas();
    expect(turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'First second part' });
    expect(turns.value[0]?.items[0]?.startedAt).toBeGreaterThanOrEqual(receivedAt);
  });

  it('Coalesces streaming text deltas until the next browser frame', () => {
    const turns = { value: [turn()] };
    const scheduled: Array<() => void> = [];
    const controller = createConversationProjectionService({
      currentWindow: () => ({ turns: turns.value, nextCursor: null }),
      publishWindow: (page) => (turns.value = [...page.turns]),
      onRecentWindowOverflow: vi.fn(),
      limitHistory: (values) => [...values],
      scheduleTextDeltaFlush: (flush) => {
        scheduled.push(flush);
        return () => undefined;
      }
    });

    expect(controller.mergeTextDelta('run-1', { itemId: 'assistant-1', text: 'one' }, 2)).toBe(
      true
    );
    expect(controller.mergeTextDelta('run-1', { itemId: 'assistant-1', text: ' two' }, 3)).toBe(
      true
    );
    expect(scheduled).toHaveLength(1);
    expect(turns.value[0]?.items).toEqual([]);

    scheduled[0]?.();

    expect(turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'one two' });
    expect(liveReplyAppend(turns.value[0]!.items[0]!)?.text).toBe('one two');
    controller.mergeTextDelta('run-1', { itemId: 'assistant-1', text: ' three' }, 4);
    scheduled[1]?.();
    expect(liveReplyAppend(turns.value[0]!.items[0]!)?.text).toBe(' three');
  });

  it('Flushes buffered deltas before applying a terminal item', () => {
    const turns = { value: [turn()] };
    let flush: (() => void) | undefined;
    const controller = createConversationProjectionService({
      currentWindow: () => ({ turns: turns.value, nextCursor: null }),
      publishWindow: (page) => (turns.value = [...page.turns]),
      onRecentWindowOverflow: vi.fn(),
      limitHistory: (values) => [...values],
      scheduleTextDeltaFlush: (operation) => {
        flush = operation;
        return () => (flush = undefined);
      }
    });

    controller.mergeTextDelta('run-1', { itemId: 'assistant-1', text: 'draft' }, 2);
    expect(
      controller.mergeItem(
        'run-1',
        {
          itemId: 'assistant-1',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: 'final' }
        },
        3
      )
    ).toBe(true);

    expect(flush).toBeUndefined();
    expect(turns.value[0]?.items[0]).toMatchObject({
      status: 'COMPLETED',
      payload: { text: 'final' }
    });
  });

  it('publishes accepted text and terminal Run status together before the next browser frame', () => {
    let window: ConversationWindow = { turns: [turn()], nextCursor: 'older' };
    const publishWindow = vi.fn((page: ConversationWindow) => {
      window = page;
    });
    const cancelFlush = vi.fn();
    const controller = createConversationProjectionService({
      currentWindow: () => window,
      publishWindow,
      onRecentWindowOverflow: vi.fn(),
      limitHistory: (values) => [...values],
      scheduleTextDeltaFlush: () => cancelFlush
    });

    expect(controller.mergeTextDelta('run-1', { itemId: 'reply', text: 'accepted' }, 2)).toBe(true);
    expect(publishWindow).not.toHaveBeenCalled();

    controller.syncRunStatus('run-1', 'SUCCEEDED');

    expect(cancelFlush).toHaveBeenCalledOnce();
    expect(publishWindow).toHaveBeenCalledOnce();
    expect(window).toMatchObject({
      turns: [{ status: 'SUCCEEDED', items: [{ id: 'reply', payload: { text: 'accepted' } }] }],
      nextCursor: 'older'
    });
    expect(controller.mergeTextDelta('run-1', { itemId: 'reply', text: 'late' }, 3)).toBe(false);
  });

  it.each([{ itemId: 'reply' }, {}])('keeps streaming across a live user steer (%j)', (target) => {
    const { turns, controller } = state();
    controller.mergeTextDelta('run-1', { ...target, text: 'One' }, 2);
    controller.mergeItem(
      'run-1',
      {
        itemId: 'steer',
        kind: 'user_message',
        status: 'COMPLETED',
        payload: { text: 'Continue' }
      },
      3
    );
    expect(controller.mergeTextDelta('run-1', { ...target, text: ' two' }, 4)).toBe(true);
    controller.flushPendingTextDeltas();
    expect(turns.value[0]?.items).toMatchObject([
      {
        kind: 'assistant_message',
        status: 'IN_PROGRESS',
        completedAt: null,
        payload: { text: 'One two' }
      },
      { id: 'steer', status: 'COMPLETED' }
    ]);
    controller.mergeItem(
      'run-1',
      { itemId: 'tool', kind: 'tool_call', status: 'IN_PROGRESS', payload: {} },
      5
    );
    expect(turns.value[0]?.items[0]?.status).toBe('COMPLETED');
  });

  it.each([
    ['live steer', {}, true],
    ['another Turn', { turnId: 'other' }, false],
    ['another Run', { runId: 'other' }, false],
    ['a gap', { segmentIndex: 2 }, false],
    ['a terminal Run', { status: 'SUCCEEDED' }, false],
    ['an empty Segment', { items: [] }, false]
  ] as const)('checks the owner of a pre-steer delta across %s', (_, override, accepted) => {
    const previous = {
      ...turn('SUCCEEDED'),
      id: 'prior',
      turnId: 'turn-1',
      segmentIndex: 0,
      items: [
        {
          id: 'reply',
          kind: 'assistant_message',
          status: 'IN_PROGRESS',
          payload: { text: 'First' }
        }
      ]
    };
    const current = {
      ...turn(),
      id: 'next',
      turnId: 'turn-1',
      segmentIndex: 1,
      items: [
        { id: 'steer', kind: 'user_message', status: 'COMPLETED', payload: { text: 'Continue' } }
      ],
      ...override
    };
    const { controller } = state([previous, current]);
    expect(
      controller.mergeTextDelta('run-1', { segmentId: 'prior', itemId: 'reply', text: ' more' }, 3)
    ).toBe(accepted);
    controller.flushPendingTextDeltas();
  });

  it('keeps a post-steer reply open when the previous reply receives its final body', () => {
    const { turns, controller } = state();
    const target = { sessionId: 'session-1', turnId: 'turn-1', runId: 'run-1' };
    const emit = (sequence: number, change: Parameters<typeof controller.applyTurnEvent>[1]) =>
      controller.applyTurnEvent({ ...target, sequence, createdAt: sequence }, change);
    const delta = (sequence: number, itemId: string, text: string) =>
      emit(sequence, { delta: { itemId, text } });
    delta(2, 'first', 'Draft');
    for (const sequence of [3, 4]) {
      emit(sequence, {
        item: {
          itemId: `steer-${sequence}`,
          kind: 'user_message',
          status: 'COMPLETED',
          payload: { text: 'Continue' }
        }
      });
    }
    emit(5, {
      item: {
        itemId: 'second',
        kind: 'assistant_message',
        status: 'IN_PROGRESS',
        payload: { text: '' }
      }
    });
    delta(6, 'second', 'New');
    emit(7, {
      item: {
        itemId: 'first',
        kind: 'assistant_message',
        status: 'COMPLETED',
        payload: { text: 'Final' }
      }
    });
    expect(delta(8, 'first', ' stale')).toBe(false);
    expect(delta(9, 'second', ' reply')).toBe(true);
    controller.flushPendingTextDeltas();
    expect(turns.value[0]?.items).toMatchObject([
      { id: 'first', status: 'COMPLETED', payload: { text: 'Final' } },
      { id: 'steer-3' },
      { id: 'steer-4' },
      { id: 'second', status: 'IN_PROGRESS', payload: { text: 'New reply' } }
    ]);
  });

  it('keeps a streaming reply continuous when a projected collaboration message arrives', () => {
    const { turns, controller } = state();
    controller.mergeTextDelta('run-1', { text: 'One' }, 2);
    controller.mergeItem(
      'run-1',
      {
        itemId: 'collaborator',
        kind: 'user_message',
        status: 'COMPLETED',
        processGroup: { id: 'process', isStart: true },
        payload: { text: 'Update' }
      },
      3
    );
    controller.mergeTextDelta('run-1', { text: ' two' }, 4);
    controller.flushPendingTextDeltas();
    expect(turns.value[0]?.items).toMatchObject([
      { kind: 'assistant_message', status: 'IN_PROGRESS', payload: { text: 'One two' } },
      { id: 'collaborator', processGroup: { id: 'process', isStart: true } }
    ]);
    controller.mergeItem(
      'run-1',
      {
        itemId: 'tool',
        kind: 'tool_call',
        status: 'COMPLETED',
        payload: {}
      },
      5
    );
    expect(turns.value[0]?.items[0]?.status).toBe('COMPLETED');
  });

  it('Rejects late Items and deltas from rewinding a terminal message to streaming', () => {
    const { turns, controller } = state();
    expect(
      controller.mergeItem(
        'run-1',
        {
          itemId: 'assistant-1',
          kind: 'assistant_message',
          status: 'IN_PROGRESS',
          payload: { text: 'Draft', format: 'markdown', model: null }
        },
        2
      )
    ).toBe(true);
    expect(
      controller.mergeItem(
        'run-1',
        {
          itemId: 'assistant-1',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: 'Done', format: 'markdown', model: null }
        },
        3
      )
    ).toBe(true);

    expect(
      controller.mergeItem(
        'run-1',
        {
          itemId: 'assistant-1',
          kind: 'assistant_message',
          status: 'IN_PROGRESS',
          payload: { text: 'Stale', format: 'markdown', model: null }
        },
        2
      )
    ).toBe(false);
    expect(controller.mergeTextDelta('run-1', { itemId: 'assistant-1', text: ' late' }, 4)).toBe(
      false
    );
    expect(turns.value[0]?.items[0]).toMatchObject({
      id: 'assistant-1',
      status: 'COMPLETED',
      payload: { text: 'Done' }
    });
  });

  it('Preserves Run event times for live user and Agent Items', () => {
    const { turns, controller } = state();
    controller.mergeTextDelta(
      'run-1',
      { itemId: 'reply', text: 'Live reply' },
      2,
      1_700_000_000_100
    );
    controller.mergeItem(
      'run-1',
      {
        itemId: 'user-2',
        kind: 'user_message',
        status: 'COMPLETED',
        startedAt: 1_700_000_000_150,
        completedAt: 1_700_000_000_175,
        payload: { text: 'Follow-up question' }
      },
      3,
      1_700_000_000_200
    );

    expect(turns.value[0]?.items[0]?.completedAt).toBeNull();
    controller.mergeItem(
      'run-1',
      {
        itemId: 'reply',
        kind: 'assistant_message',
        status: 'COMPLETED',
        payload: { text: 'Live reply completed' }
      },
      4,
      1_700_000_000_300
    );

    expect(turns.value[0]?.items).toEqual([
      expect.objectContaining({
        kind: 'assistant_message',
        startedAt: 1_700_000_000_100,
        completedAt: 1_700_000_000_300
      }),
      expect.objectContaining({
        kind: 'user_message',
        startedAt: 1_700_000_000_150,
        completedAt: 1_700_000_000_175
      })
    ]);
  });

  it('Updates context compaction in place from start to finish', () => {
    const { turns, controller } = state();
    controller.mergeItem(
      'run-1',
      {
        itemId: 'compaction-1',
        kind: 'context_compaction',
        status: 'IN_PROGRESS',
        payload: { phase: 'STARTED' }
      },
      2
    );
    controller.mergeItem(
      'run-1',
      {
        itemId: 'compaction-1',
        kind: 'context_compaction',
        status: 'COMPLETED',
        payload: { phase: 'COMPLETED' }
      },
      3
    );

    expect(turns.value[0]?.items).toEqual([
      expect.objectContaining({
        id: 'compaction-1',
        kind: 'context_compaction',
        status: 'COMPLETED',
        payload: { phase: 'COMPLETED' }
      })
    ]);
  });

  it('keeps a reply streaming across Compact updates, even for deltas without an Item ID', () => {
    const { turns, controller } = state();
    controller.mergeTextDelta('run-1', { text: 'First' }, 1);
    for (const [sequence, status, phase] of [
      [2, 'IN_PROGRESS', 'STARTED'],
      [3, 'COMPLETED', 'COMPLETED']
    ] as const) {
      controller.mergeItem(
        'run-1',
        {
          itemId: 'compact',
          kind: 'context_compaction',
          status,
          payload: { mode: 'BACKGROUND', phase }
        },
        sequence
      );
      expect(turns.value[0]?.items[0]).toMatchObject({ status: 'IN_PROGRESS' });
    }
    controller.mergeTextDelta('run-1', { text: ' reply' }, 4);
    controller.flushPendingTextDeltas();
    expect(turns.value[0]?.items).toMatchObject([
      { kind: 'assistant_message', status: 'IN_PROGRESS', payload: { text: 'First reply' } },
      { id: 'compact', status: 'COMPLETED' }
    ]);
    controller.mergeItem('run-1', { itemId: 'tool', kind: 'tool_call', status: 'COMPLETED' }, 5);
    expect(turns.value[0]?.items[0]?.status).toBe('COMPLETED');
  });

  it('Stitches Codex reasoning by section index while preserving section order', () => {
    const { turns, controller } = state();
    for (const [sequence, index, text] of [
      [2, 1, 'Second segment'],
      [3, 0, 'First'],
      [4, 0, ' segment']
    ] as const) {
      controller.mergeItem(
        'run-1',
        {
          itemId: 'reasoning-1',
          kind: 'reasoning',
          status: 'IN_PROGRESS',
          merge: true,
          append: 'sections',
          payload: { representation: 'summary', sections: [{ index, text }] }
        },
        sequence
      );
      if (sequence === 2) {
        const initialGroup = conversationDisplayItems(turns.value[0]!.items)[0];
        expect(initialGroup?.type === 'reasoning_group' && initialGroup.preview?.text).toBe(
          'Second segment'
        );
      }
    }

    expect(turns.value[0]?.items[0]?.payload).toEqual({
      representation: 'summary',
      sections: [
        { index: 0, text: 'First segment' },
        { index: 1, text: 'Second segment' }
      ]
    });
    const group = conversationDisplayItems(turns.value[0]!.items)[0];
    expect(group?.type).toBe('reasoning_group');
    if (group?.type === 'reasoning_group') {
      expect(group.preview).toEqual({
        id: 'reasoning-1',
        text: 'First segment',
        representation: 'summary'
      });
    }
    controller.mergeItem(
      'run-1',
      {
        itemId: 'reasoning-1',
        kind: 'reasoning',
        status: 'COMPLETED',
        merge: true,
        append: 'sections',
        payload: { representation: 'summary', sections: [{ index: 1, text: ' finished' }] }
      },
      5
    );
    expect(turns.value[0]?.status).toBe('RUNNING');
    expect(turns.value[0]?.items[0]?.status).toBe('COMPLETED');
    const completedGroup = conversationDisplayItems(turns.value[0]!.items)[0];
    expect(completedGroup?.type === 'reasoning_group' && completedGroup.text).toBe(
      'First segment\n\nSecond segment finished'
    );
    expect(completedGroup?.type === 'reasoning_group' && completedGroup.preview?.text).toBe(
      'First segment'
    );
  });

  it('splits replies on new work items but not on late output from an existing command', () => {
    const { turns, controller } = state();
    controller.mergeTextDelta('run-1', { text: 'Check first.' }, 2);
    controller.mergeItem(
      'run-1',
      {
        itemId: 'command-1',
        kind: 'command_execution',
        status: 'COMPLETED',
        payload: { command: 'pwd' }
      },
      3
    );
    controller.mergeTextDelta('run-1', { text: 'Check complete.' }, 4);
    controller.mergeItem(
      'run-1',
      {
        itemId: 'command-1',
        kind: 'command_execution',
        status: 'COMPLETED',
        merge: true,
        payload: { outputPreview: '/workspace\ncompleted' }
      },
      5
    );
    expect(turns.value[0]?.items[2]).toMatchObject({ status: 'IN_PROGRESS' });
    controller.mergeTextDelta('run-1', { text: ' Results confirmed.' }, 6);
    controller.mergeItem(
      'run-1',
      {
        itemId: 'plan-1',
        kind: 'plan',
        status: 'COMPLETED',
        payload: { explanation: 'Implementation starts.' }
      },
      7
    );

    expect(turns.value[0]?.items).toMatchObject([
      { kind: 'assistant_message', status: 'COMPLETED', payload: { text: 'Check first.' } },
      {
        kind: 'command_execution',
        id: 'command-1',
        payload: { command: 'pwd', outputPreview: '/workspace\ncompleted' }
      },
      {
        kind: 'assistant_message',
        status: 'COMPLETED',
        payload: { text: 'Check complete. Results confirmed.' }
      },
      { kind: 'plan' }
    ]);
  });

  it('Converges the preceding segments and aligns Rewind boundaries when a live Segment is created', () => {
    const { turns, controller } = state([
      {
        ...turn(),
        id: 'turn-1:segment:0',
        turnId: 'turn-1',
        segmentIndex: 0,
        rewind: { before: null, after: 'native-turn-1' }
      }
    ]);

    controller.mergeItem(
      'run-1',
      {
        itemId: 'tool-1',
        kind: 'tool_call',
        status: 'IN_PROGRESS',
        turnId: 'turn-1',
        segmentId: 'turn-1:segment:1',
        segmentIndex: 1,
        payload: { toolName: 'read' }
      },
      2
    );

    expect(turns.value).toHaveLength(2);
    expect(turns.value[0]).toMatchObject({
      id: 'turn-1:segment:0',
      status: 'SUCCEEDED'
    });
    expect(turns.value[0]?.rewind).toEqual({ before: null, after: 'native-turn-1' });
    expect(turns.value[1]).toMatchObject({
      id: 'turn-1:segment:1',
      status: 'RUNNING',
      rewind: { before: null, after: 'native-turn-1' }
    });
  });

  it('Creates a live Segment from the matching native Turn after history clears the managed Run ID', () => {
    const { turns, controller } = state([
      {
        ...turn(),
        id: 'turn-1:segment:0',
        turnId: 'turn-1',
        runId: null,
        segmentIndex: 0,
        items: []
      }
    ]);

    controller.mergeItem(
      'run-1',
      {
        itemId: 'tool-1',
        kind: 'tool_call',
        status: 'IN_PROGRESS',
        turnId: 'turn-1',
        segmentId: 'turn-1:segment:1',
        segmentIndex: 1,
        payload: { toolName: 'read' }
      },
      2
    );

    expect(turns.value).toHaveLength(2);
    expect(turns.value[1]).toMatchObject({
      id: 'turn-1:segment:1',
      turnId: 'turn-1',
      runId: 'run-1',
      segmentIndex: 1,
      items: [expect.objectContaining({ id: 'tool-1' })]
    });
  });

  it('Assigns sequence protection for a live Segment to the new Segment instead of the previous one', () => {
    const { turns, controller } = state([
      {
        ...turn(),
        id: 'turn-1:segment:0',
        turnId: 'turn-1',
        segmentIndex: 0,
        items: []
      }
    ]);

    controller.mergeItem(
      'run-1',
      {
        itemId: 'tool-live',
        kind: 'tool_call',
        status: 'IN_PROGRESS',
        turnId: 'turn-1',
        segmentId: 'turn-1:segment:1',
        segmentIndex: 1,
        payload: { toolName: 'read' }
      },
      10
    );
    controller.mergeLatest({
      turns: [
        {
          ...turn(),
          id: 'turn-1:segment:1',
          turnId: 'turn-1',
          segmentIndex: 1,
          items: []
        }
      ],
      nextCursor: null,
      snapshotSequence: 9,
      source: 'runtime',
      readAt: 1,
      latestVisibleAt: 1
    });

    expect(turns.value.find((entry) => entry.id === 'turn-1:segment:1')?.items).toEqual([
      expect.objectContaining({ id: 'tool-live' })
    ]);
  });

  it('Keeps a Turn ordered during historical patching when the live Segment time is incomplete', () => {
    const { turns, controller } = state([
      {
        ...turn('SUCCEEDED'),
        id: 'turn-1:segment:0',
        turnId: 'turn-1',
        segmentIndex: 0,
        startedAt: 100,
        items: []
      },
      {
        ...turn(),
        id: 'turn-1:segment:1',
        turnId: 'turn-1',
        segmentIndex: 1,
        startedAt: null,
        items: []
      }
    ]);

    controller.mergeLatest({
      turns: [{ ...turn(), id: 'turn-2', runId: 'run-2', startedAt: 200 }],
      nextCursor: null,
      snapshotSequence: 2,
      source: 'runtime',
      latestVisibleAt: 200
    });

    expect(turns.value.map((entry) => entry.id)).toEqual([
      'turn-1:segment:0',
      'turn-1:segment:1',
      'turn-2'
    ]);
  });

  it('Completes a live Segment start time when its first Item arrives', () => {
    const { turns, controller } = state([
      {
        ...turn(),
        id: 'turn-1:segment:0',
        turnId: 'turn-1',
        segmentIndex: 0,
        startedAt: null,
        items: []
      }
    ]);

    controller.mergeItem(
      'run-1',
      {
        itemId: 'tool-live',
        kind: 'tool_call',
        status: 'IN_PROGRESS',
        payload: { toolName: 'read' }
      },
      2,
      150
    );

    expect(turns.value[0]?.startedAt).toBe(150);
  });

  it('Writes final text to the maximum segmentIndex rather than the last array item when the array is temporarily out of order', () => {
    const { turns, controller } = state([
      {
        ...turn(),
        id: 'turn-1:segment:1',
        turnId: 'turn-1',
        segmentIndex: 1,
        items: []
      },
      {
        ...turn('SUCCEEDED'),
        id: 'turn-1:segment:0',
        turnId: 'turn-1',
        segmentIndex: 0,
        items: []
      }
    ]);

    controller.mergeTextDelta('run-1', { text: 'Final response' }, 3, 200);
    controller.flushPendingTextDeltas();

    expect(turns.value.find((entry) => entry.segmentIndex === 1)?.items).toEqual([
      expect.objectContaining({
        kind: 'assistant_message',
        payload: expect.objectContaining({ text: 'Final response' })
      })
    ]);
    expect(turns.value.find((entry) => entry.segmentIndex === 0)?.items).toEqual([]);
  });

  it('Truncates older live output while retaining the latest tail', () => {
    const { turns, controller } = state();
    controller.mergeTextDelta('run-1', { text: 'Old '.repeat(80_000) }, 2);
    controller.mergeTextDelta('run-1', { text: 'Latest tail' }, 3);
    controller.flushPendingTextDeltas();
    const payload = turns.value[0]?.items[0]?.payload as {
      text?: string;
      truncated?: boolean;
    };

    expect(payload.truncated).toBe(true);
    expect(payload.text?.length).toBeLessThanOrEqual(MAX_CONVERSATION_ITEM_TEXT_CHARACTERS);
    expect(payload.text).toMatch(
      /^This record is too long\. The browser shows only the end of its text\.\n\n/u
    );
    expect(payload.text).toMatch(/Latest tail$/u);
  });

  it('Applies the same body limit to a giant terminal snapshot before reactive projection', () => {
    const { turns, controller } = state();
    controller.mergeLatest({
      turns: [
        {
          ...turn('SUCCEEDED'),
          items: [
            {
              id: 'assistant',
              kind: 'assistant_message',
              status: 'COMPLETED',
              payload: { text: `Old ${'content '.repeat(80_000)}Final` }
            }
          ]
        }
      ],
      nextCursor: null,
      snapshotSequence: 10
    });
    const payload = turns.value[0]?.items[0]?.payload as {
      text?: string;
      truncated?: boolean;
    };

    expect(payload.truncated).toBe(true);
    expect(payload.text?.length).toBeLessThanOrEqual(MAX_CONVERSATION_ITEM_TEXT_CHARACTERS);
    expect(payload.text).toMatch(/Final$/u);
  });

  it('Does not let an older snapshot arriving after a live sequence overwrite displayed content', () => {
    const { turns, controller } = state();
    controller.mergeTextDelta('run-1', { text: 'Full Answer' }, 8);
    controller.mergeLatest({
      turns: [turn('RUNNING')],
      nextCursor: null,
      snapshotSequence: 7
    });
    expect(turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'Full Answer' });
  });

  it('Accepts Node-authoritative content without comparing timestamps or text lengths', () => {
    const current: ConversationTurn = {
      ...turn('SUCCEEDED'),
      completedAt: 20,
      items: [
        {
          id: 'assistant',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: 'Full final answer already shown' }
        }
      ]
    };
    const { turns, controller } = state([current]);

    controller.mergeLatest({
      source: 'official',
      latestVisibleAt: 10,
      turns: [
        {
          ...current,
          completedAt: 10,
          items: [
            {
              id: 'assistant',
              kind: 'assistant_message',
              status: 'COMPLETED',
              payload: { text: 'Old Answer' }
            }
          ]
        }
      ],
      nextCursor: null,
      snapshotSequence: 100
    });

    expect(turns.value[0]?.items[0]?.payload).toMatchObject({
      text: 'Old Answer'
    });
  });

  it('Replaces a live streaming body with a shorter complete body from the final snapshot', () => {
    const current: ConversationTurn = {
      ...turn('SUCCEEDED'),
      items: [
        {
          id: 'assistant',
          kind: 'assistant_message',
          status: 'IN_PROGRESS',
          payload: { text: 'Long Live Streaming Temporary Body' }
        }
      ]
    };
    const { turns, controller } = state([current]);

    controller.mergeLatest({
      turns: [
        {
          ...current,
          items: [
            {
              id: 'assistant',
              kind: 'assistant_message',
              status: 'COMPLETED',
              payload: { text: 'Final body' }
            }
          ]
        }
      ],
      nextCursor: null,
      snapshotSequence: 10
    });

    expect(turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'Final body' });
  });

  it('Converges a live projection to the existing final-state body when a newer snapshot arrives', () => {
    const { turns, controller } = state();
    controller.mergeTextDelta('run-1', { text: 'Long real-time final body' }, 4);
    turns.value = turns.value.map((value) => ({
      ...value,
      status: 'SUCCEEDED',
      items: value.items.map((item) => ({ ...item, status: 'COMPLETED' }))
    }));

    controller.mergeLatest({
      turns: [
        {
          ...turn('SUCCEEDED'),
          items: [
            {
              id: 'assistant',
              kind: 'assistant_message',
              status: 'COMPLETED',
              payload: { text: 'Shorter final body' }
            }
          ]
        }
      ],
      nextCursor: null,
      snapshotSequence: 10
    });

    expect(turns.value[0]?.items[0]?.payload).toMatchObject({ text: 'Shorter final body' });
  });

  it('Allows a newer final-state snapshot to replace a live projection with fewer normalized Items', () => {
    const current: ConversationTurn = {
      ...turn('SUCCEEDED'),
      completedAt: 10,
      items: [
        {
          id: 'tool-call',
          kind: 'tool_call',
          status: 'COMPLETED',
          payload: { text: 'Call' }
        },
        {
          id: 'tool-result',
          kind: 'tool_result',
          status: 'COMPLETED',
          payload: { text: 'Results' }
        }
      ]
    };
    const { turns, controller } = state([current]);

    controller.mergeLatest({
      source: 'runtime',
      latestVisibleAt: 20,
      turns: [
        {
          ...current,
          completedAt: 20,
          items: [
            {
              id: 'normalized-tool',
              kind: 'tool_call',
              status: 'COMPLETED',
              payload: { text: 'Call\nResults' }
            }
          ]
        }
      ],
      nextCursor: null,
      snapshotSequence: 100
    });

    expect(turns.value[0]?.items).toEqual([expect.objectContaining({ id: 'normalized-tool' })]);
  });

  it('Preserves projection references when Watch returns the same message page', () => {
    const current = {
      ...turn('SUCCEEDED'),
      completedAt: 20,
      items: [
        {
          id: 'assistant',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: 'Final Answer' }
        }
      ]
    } satisfies ConversationTurn;
    const { turns, controller } = state([current]);
    const previous = turns.value;

    expect(
      controller.mergeLatest({
        source: 'official',
        latestVisibleAt: 20,
        turns: [structuredClone(current)],
        nextCursor: null,
        snapshotSequence: 100
      })
    ).toBe(false);
    expect(turns.value).toBe(previous);
  });

  it('Does not publish an unchanged Watch confirmation to synchronous observers', () => {
    const current = { ...turn('SUCCEEDED'), completedAt: 20 };
    const { turns, projection } = createConversationProjectionState({
      limitHistory: (values) => [...values],
      onRecentWindowOverflow: vi.fn()
    });
    projection.restoreWindow([current], null);
    const previous = turns.value;
    const published = vi.fn();
    const stop = watch(turns, published, { flush: 'sync' });
    try {
      expect(
        projection.mergeLatest({
          turns: [structuredClone(current)],
          nextCursor: 'older',
          snapshotSequence: 100
        })
      ).toBe(false);
      expect(turns.value).toBe(previous);
      expect(published).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it('does not revisit unrelated history payloads when a tail snapshot changes', () => {
    const readHistory = vi.fn(() => 'Retained tool output');
    const history = {
      ...turn('SUCCEEDED'),
      id: 'history',
      items: [
        {
          id: 'tool',
          kind: 'tool_call',
          status: 'COMPLETED',
          payload: {
            get text() {
              return readHistory();
            }
          }
        }
      ]
    } satisfies ConversationTurn;
    const { turns, projection } = createConversationProjectionState({
      limitHistory: limitConversationHistory,
      onRecentWindowOverflow: vi.fn()
    });
    projection.replaceRecent({ turns: [history, turn()], nextCursor: null });
    const retained = turns.value[0];
    readHistory.mockClear();

    expect(
      projection.mergeLatest({ turns: [{ ...turn(), completedAt: 30 }], nextCursor: null })
    ).toBe(true);
    expect(turns.value[0]).toBe(retained);
    expect(turns.value[1]?.completedAt).toBe(30);
    expect(readHistory).not.toHaveBeenCalled();
  });

  it('retains unchanged snapshot units when another unit changes', () => {
    const history = {
      ...turn('SUCCEEDED'),
      id: 'history',
      rewind: { before: null, after: 'native-history' }
    };
    const { turns, controller } = state([history, turn()]);

    expect(
      controller.mergeLatest({
        turns: [structuredClone(history), { ...turn(), status: 'SUCCEEDED' }],
        nextCursor: null
      })
    ).toBe(true);
    expect(turns.value[0]).toBe(history);
    expect(turns.value[1]?.status).toBe('SUCCEEDED');
  });

  it('treats reordered JSON keys and omitted optional fields as unchanged', () => {
    const current = {
      ...turn(),
      items: [
        {
          id: 'tool',
          kind: 'tool_call',
          status: 'COMPLETED',
          payload: { text: 'Output', details: { code: 0, path: '/work', diagnostic: undefined } }
        }
      ]
    };
    const { turns, controller } = state([current]);
    const prior = turns.value;

    expect(
      controller.mergeLatest({
        turns: [
          {
            ...turn(),
            items: [
              {
                status: 'COMPLETED',
                kind: 'tool_call',
                id: 'tool',
                payload: { details: { path: '/work', code: 0 }, text: 'Output' }
              }
            ]
          }
        ],
        nextCursor: null
      })
    ).toBe(false);
    expect(turns.value).toBe(prior);
  });

  it.each([
    { text: 'Changed', details: { code: 0 } },
    { text: 'Output', details: { code: 1 } },
    { text: 'Output' },
    { text: 'Output', details: null },
    { text: 'Output', details: [0] }
  ])('publishes nested payload changes without mutating cached units: %j', (payload) => {
    const current = {
      ...turn(),
      items: [
        {
          id: 'tool',
          kind: 'tool_call',
          status: 'COMPLETED',
          payload: { text: 'Output', details: { code: 0 } }
        }
      ]
    };
    const { turns, controller } = state([current]);
    expect(
      controller.mergeLatest({
        turns: [{ ...current, items: [{ ...current.items[0]!, payload }] }],
        nextCursor: null
      })
    ).toBe(true);
    expect(turns.value[0]?.items[0]?.payload).toEqual(payload);
    expect(current.items[0]?.payload).toEqual({ text: 'Output', details: { code: 0 } });
  });

  it('Publishes only the final bounded snapshot and its reconstructed cursor', () => {
    const overflow = vi.fn();
    const { turns, nextCursor, projection } = createConversationProjectionState({
      limitHistory: (values) => values.slice(-10),
      onRecentWindowOverflow: overflow
    });
    projection.restoreWindow([turn('SUCCEEDED')], 'previous-cursor');
    const published: { ids: string[]; cursor: string | null }[] = [];
    const stop = watch(
      turns,
      (value) => published.push({ ids: value.map(({ id }) => id), cursor: nextCursor.value }),
      { flush: 'sync' }
    );
    try {
      expect(
        projection.mergeLatest({
          turns: Array.from({ length: 31 }, (_, index) => ({
            ...turn(),
            id: `new-${index}`,
            runId: `run-${index + 2}`
          })),
          nextCursor: 'incoming-cursor',
          snapshotSequence: 100
        })
      ).toBe(true);
      expect(published).toEqual([
        { ids: Array.from({ length: 10 }, (_, index) => `new-${index + 21}`), cursor: null }
      ]);
      expect(overflow).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it.each([null, 'older-user-history'])(
    'keeps explicitly loaded history and its %s cursor when a refresh covers only the latest six Segments',
    (cursor) => {
      const loaded = Array.from({ length: 9 }, (_, index) => ({
        ...turn('SUCCEEDED'),
        id: `segment-${index}`,
        rewind: { before: null, after: `native-${index}` }
      }));
      const { turns, nextCursor, controller } = state(loaded);
      controller.restore(turns.value);
      nextCursor.value = cursor;
      expect(
        controller.mergeLatest({
          turns: structuredClone(loaded.slice(-6)),
          nextCursor: 'before-segment-3',
          snapshotSequence: 100
        })
      ).toBe(false);
      expect(turns.value.map(({ id }) => id)).toEqual(loaded.map(({ id }) => id));
      expect(turns.value[0]!.rewind).toEqual({ before: null, after: 'native-0' });
      expect(nextCursor.value).toBe(cursor);
    }
  );

  it('updates loaded Segments without inserting an unread Segment before its history page', () => {
    const segment = (index: number): ConversationTurn => ({
      ...turn('SUCCEEDED'),
      id: `turn-1:segment:${index}`,
      turnId: 'turn-1',
      segmentIndex: index
    });
    const loaded = [segment(3), segment(4)];
    const { turns, nextCursor, controller } = state(loaded);
    nextCursor.value = 'before-3';
    const patch = (index: number) => ({
      ...segment(index),
      items: [
        { id: `tool-${index}`, kind: 'tool_call', status: 'COMPLETED', payload: { text: 'Done' } }
      ]
    });

    expect(
      controller.mergeLatest(
        { turns: [patch(0)], nextCursor: 'before-3', snapshotSequence: 20 },
        'segment-update'
      )
    ).toBe(false);
    expect(turns.value).toBe(loaded);
    expect(nextCursor.value).toBe('before-3');

    controller.mergeOlderPage({ turns: [patch(0), segment(1), segment(2)], nextCursor: null });
    expect(turns.value.map((entry) => entry.segmentIndex)).toEqual([0, 1, 2, 3, 4]);
    expect(nextCursor.value).toBeNull();
    expect(
      controller.mergeLatest(
        { turns: [patch(1)], nextCursor: null, snapshotSequence: 21 },
        'segment-update'
      )
    ).toBe(true);
    expect(turns.value.map((entry) => entry.segmentIndex)).toEqual([0, 1, 2, 3, 4]);
    expect(turns.value[1]?.items).toEqual(patch(1).items);
  });

  it('accepts a replayed tool completion for a loaded Segment omitted from the latest-six snapshot', () => {
    const loaded = Array.from({ length: 7 }, (_, index) => ({
      ...turn('SUCCEEDED'),
      id: `turn-1:segment:${index}`,
      turnId: 'turn-1',
      segmentIndex: index,
      items: [
        {
          id: `tool-${index}`,
          kind: 'tool_call',
          status: 'IN_PROGRESS',
          payload: { text: 'Before' }
        }
      ]
    }));
    const { turns, controller } = state(loaded);
    controller.replaceAuthoritative({ turns: loaded, nextCursor: null, snapshotSequence: 0 });
    controller.mergeLatest({
      turns: structuredClone(loaded.slice(-6)),
      nextCursor: 'older',
      snapshotSequence: 5
    });
    expect(
      controller.mergeItem(
        'run-1',
        {
          turnId: 'turn-1',
          segmentId: 'turn-1:segment:0',
          segmentIndex: 0,
          itemId: 'tool-0',
          kind: 'tool_call',
          status: 'COMPLETED',
          payload: { text: 'Complete exec output' }
        },
        2
      )
    ).toBe(true);
    expect(turns.value[0]!.items[0]).toMatchObject({
      status: 'COMPLETED',
      payload: { text: 'Complete exec output' }
    });
    expect(turns.value).toHaveLength(7);
  });

  it('rejects a pre-page patch only for a Segment inserted by history pagination', () => {
    const segment = (index: number, text: string): ConversationTurn => ({
      ...turn('SUCCEEDED'),
      id: `turn-1:segment:${index}`,
      turnId: 'turn-1',
      segmentIndex: index,
      items: [{ id: `tool-${index}`, kind: 'tool_call', status: 'COMPLETED', payload: { text } }]
    });
    const latest = segment(1, 'Cached');
    const { turns, controller } = state([latest]);
    const older = segment(0, 'Tool output from the page');
    controller.mergeOlderPage({ turns: [older, latest], nextCursor: null, snapshotSequence: 20 });

    const patch = (entry: ConversationTurn, sequence: number) =>
      controller.mergeLatest(
        { turns: [entry], nextCursor: null, snapshotSequence: sequence },
        'segment-update'
      );
    expect(patch(segment(0, 'Earlier tool output'), 19)).toBe(false);
    expect(patch(segment(1, 'Update to the cached Segment'), 19)).toBe(true);
    expect(turns.value[0]?.items).toEqual(older.items);
    expect(patch(segment(0, 'Later tool output'), 21)).toBe(true);
  });

  it('does not let an older-page read advance the recent window watermark', () => {
    const recent = {
      ...turn('SUCCEEDED'),
      id: 'recent:segment:0',
      turnId: 'recent',
      segmentIndex: 0
    };
    const earlier = { ...recent, id: 'earlier:segment:0', turnId: 'earlier' };
    const newest = { ...recent, id: 'newest:segment:0', turnId: 'newest' };
    const { turns, controller } = state([recent]);
    controller.mergeOlderPage({ turns: [earlier], nextCursor: null, snapshotSequence: 20 });
    expect(
      controller.reconcileInitial({
        turns: [recent, newest],
        nextCursor: 'before-recent',
        snapshotSequence: 19
      })
    ).toBe(true);
    expect(turns.value).toEqual([earlier, recent, newest]);
  });

  it('protects an older page Segment at its own watermark while admitting a live append', () => {
    const earlier = { ...turn('SUCCEEDED'), id: 'earlier', turnId: 'turn-1', segmentIndex: 0 };
    const recent = { ...earlier, id: 'recent', segmentIndex: 1 };
    const newest = { ...earlier, id: 'newest', segmentIndex: 2, status: 'RUNNING' };
    const { turns, nextCursor, controller } = state();
    controller.applySnapshot(
      { turns: [recent], nextCursor: 'older', snapshotSequence: 10 },
      'reset'
    );
    controller.mergeOlderPage({ turns: [earlier], nextCursor: 'earliest', snapshotSequence: 12 });

    expect(
      controller.mergeLiveSegments([{ ...earlier, status: 'RUNNING' }, newest], 12, false)
    ).toBe(true);
    expect(turns.value).toEqual([earlier, recent, newest]);
    expect(nextCursor.value).toBe('earliest');
  });

  it.each(['initial', 'refresh', 'cursor recovery'] as const)(
    'filters late updates only for the covered Segment: %s',
    (source) => {
      const segment = (index: number, text: string): ConversationTurn => ({
        ...turn(),
        id: `turn-1:segment:${index}`,
        turnId: 'turn-1',
        segmentIndex: index,
        items: [
          {
            id: `reply-${index}`,
            kind: 'assistant_message',
            status: 'IN_PROGRESS',
            payload: { text }
          }
        ]
      });
      const earlier = segment(0, 'Earlier');
      const current = segment(1, 'Current');
      const { turns, controller } = state([earlier, current]);
      const page = {
        turns: [segment(1, 'Current from snapshot')],
        nextCursor: 'older',
        snapshotSequence: 12
      };
      if (source === 'initial') controller.reconcileInitial(page);
      else if (source === 'refresh') controller.mergeLatest(page);
      else controller.recoverWindow(page);

      const event = (index: number) => ({
        segmentId: `turn-1:segment:${index}`,
        itemId: `reply-${index}`
      });
      expect(controller.mergeTextDelta('run-1', { ...event(1), text: ' from snapshot' }, 12)).toBe(
        false
      );
      expect(controller.mergeLatest({ ...page, turns: [current] }, 'segment-update')).toBe(false);
      expect(
        controller.mergeTextDelta('run-1', { ...event(0), text: ' retained update' }, 11)
      ).toBe(true);
      expect(controller.mergeTextDelta('run-1', { ...event(1), text: ' + live' }, 13)).toBe(true);
      controller.flushPendingTextDeltas();
      expect(turns.value.map((turn) => turn.items[0]?.payload)).toEqual([
        expect.objectContaining({ text: 'Earlier retained update' }),
        expect.objectContaining({ text: 'Current from snapshot + live' })
      ]);
    }
  );

  it('Preserves the older page cursor when a native history snapshot matches cached content', () => {
    const cached = { ...turn('SUCCEEDED'), startedAt: 20, completedAt: 20 };
    const { turns, nextCursor, controller } = state([cached]);
    controller.restore(turns.value);

    expect(
      controller.mergeLatest({
        source: 'native',
        latestVisibleAt: 20,
        turns: [structuredClone(cached)],
        nextCursor: 'older-native-history',
        snapshotSequence: 100
      })
    ).toBe(false);

    expect(nextCursor.value).toBe('older-native-history');
  });

  it('Merges text fragments by native message ID and keeps adjacent Agent messages separate', () => {
    const { turns, controller } = state();

    controller.mergeTextDelta('run-1', { itemId: 'codex:message-1', text: 'Article ' }, 2);
    controller.mergeTextDelta('run-1', { itemId: 'codex:message-1', text: 'one' }, 3);
    controller.mergeItem(
      'run-1',
      {
        itemId: 'codex:message-1',
        kind: 'assistant_message',
        status: 'COMPLETED',
        payload: { text: 'Article one', format: 'markdown', model: null }
      },
      4
    );
    controller.mergeTextDelta('run-1', { itemId: 'codex:message-2', text: 'Article two' }, 5);
    controller.mergeItem(
      'run-1',
      {
        itemId: 'codex:message-2',
        kind: 'assistant_message',
        status: 'COMPLETED',
        payload: { text: 'Article two', format: 'markdown', model: null }
      },
      6
    );

    expect(
      turns.value[0]?.items
        .filter((item) => item.kind === 'assistant_message')
        .map((item) => ({ id: item.id, text: (item.payload as { text?: string }).text }))
    ).toEqual([
      { id: 'codex:message-1', text: 'Article one' },
      { id: 'codex:message-2', text: 'Article two' }
    ]);
  });
});
