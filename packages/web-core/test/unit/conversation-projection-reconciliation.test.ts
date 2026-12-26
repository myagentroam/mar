import { turn, state } from './support/conversation-projection-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { watch } from 'vue';
import { createConversationProjectionState } from '../../src/service/conversation-projection-service.js';
import type { ConversationTurn } from '../../src/model/workbench.js';
import {
  limitConversationHistory,
  MAX_CONVERSATION_ITEM_TEXT_CHARACTERS
} from '../../src/util/conversation-history.js';
import { conversationDisplayItems } from '../../src/util/conversation-presentation.js';

describe('Web Conversation Projection State', () => {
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
