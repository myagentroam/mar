import { expect, it, vi } from 'vitest';
import type { NodeConversationTurn } from '../../mar-node/src/runtime-model.js';
import { projectConversationEvent } from '../../mar-node/src/session/runtime/conversation-projection.js';
import { projectWorkbenchPayload } from '../../mar-node/src/service/workbench-event-projection.js';
import { createConversationProjectionService } from '../../packages/web-core/src/service/conversation-projection-service.js';
import type { ConversationTurn } from '../../packages/web-core/src/model/workbench.js';

const owner = { sessionId: 'session', turnId: 'turn', runId: 'run' };
const initial = { ...owner, id: owner.turnId, status: 'RUNNING', items: [] };
const item = (itemId: string, kind: string, status: string, text: string) => ({
  eventType: 'conversation.item',
  payload: { itemId, kind, status, payload: { text } }
});
const delta = (text: string, itemId?: string) => ({
  eventType: 'text.delta',
  payload: { text, ...(itemId ? { itemId } : {}) }
});
const steer = item('steer', 'user_message', 'COMPLETED', 'Continue');
const start = item('b', 'assistant_message', 'IN_PROGRESS', '');
const finish = item('a', 'assistant_message', 'COMPLETED', 'Final A');
const tool = item('tool', 'tool_call', 'IN_PROGRESS', 'Checking');
const cases = [
  {
    name: 'an earlier tool completes while a later reply streams',
    events: [
      tool,
      delta('B', 'b'),
      item('tool', 'tool_call', 'COMPLETED', 'Done'),
      delta('+', 'b')
    ],
    expected: [['B+', 'IN_PROGRESS']],
    expectedTool: { status: 'COMPLETED', payload: { text: 'Done' } }
  },
  {
    name: 'an earlier tool reports progress during an anonymous reply',
    events: [tool, delta('B'), item('tool', 'tool_call', 'IN_PROGRESS', 'Update'), delta('+')],
    expected: [['B+', 'IN_PROGRESS']],
    expectedTool: { status: 'IN_PROGRESS', payload: { text: 'Update' } }
  },
  {
    name: 'a tool fails after a steer without ending the previous segment reply',
    events: [
      tool,
      delta('B', 'b'),
      steer,
      item('tool', 'tool_call', 'FAILED', 'Error'),
      delta('+', 'b')
    ],
    expected: [['B+', 'IN_PROGRESS']],
    expectedTool: { status: 'FAILED', payload: { text: 'Error' } }
  },
  {
    name: 'a newly observed completed tool still closes the preceding reply',
    events: [delta('B', 'b'), item('new', 'tool_call', 'COMPLETED', 'Done'), delta(' stale', 'b')],
    expected: [['B', 'COMPLETED']],
    expectedTool: { status: 'COMPLETED', payload: { text: 'Done' } }
  },
  {
    name: 'same-frame reply switch with a late fragment before paint',
    events: [delta('A', 'a'), steer, delta('+', 'a'), delta('B', 'b'), delta(' stale', 'a')],
    expected: [
      ['A+', 'COMPLETED'],
      ['B', 'IN_PROGRESS']
    ]
  },
  {
    name: 'new reply starting with a delta after steer',
    events: [delta('A', 'a'), steer, delta('B', 'b'), delta(' stale', 'a')],
    expected: [
      ['A', 'COMPLETED'],
      ['B', 'IN_PROGRESS']
    ]
  },
  {
    name: 'pending reply receives its first text after steer',
    events: [item('a', 'assistant_message', 'PENDING', ''), steer, delta('A', 'a')],
    expected: [['A', 'IN_PROGRESS']]
  },
  {
    name: 'consecutive steers followed by anonymous text and tool',
    events: [
      delta('A'),
      steer,
      item('again', 'user_message', 'COMPLETED', 'More'),
      delta('+'),
      tool
    ],
    expected: [['A+', 'COMPLETED']]
  },
  {
    name: 'identified delta after steer',
    events: [delta('A', 'a'), steer, delta('+', 'a')],
    expected: [['A+', 'IN_PROGRESS']]
  },
  {
    name: 'anonymous delta after steer',
    events: [delta('A'), steer, delta('+')],
    expected: [['A+', 'IN_PROGRESS']]
  },
  {
    name: 'late final after next reply',
    events: [delta('A', 'a'), steer, start, delta('B', 'b'), finish],
    expected: [
      ['Final A', 'COMPLETED'],
      ['B', 'IN_PROGRESS']
    ]
  },
  {
    name: 'tool after steer',
    events: [delta('A', 'a'), steer, tool],
    expected: [['A', 'COMPLETED']]
  },
  {
    name: 'new reply after steer',
    events: [delta('A', 'a'), steer, start],
    expected: [
      ['A', 'COMPLETED'],
      ['', 'IN_PROGRESS']
    ]
  },
  {
    name: 'late start after final',
    events: [delta('A', 'a'), steer, finish, item('a', 'assistant_message', 'IN_PROGRESS', '')],
    expected: [['Final A', 'COMPLETED']]
  },
  {
    name: 'late delta after final',
    events: [delta('A', 'a'), steer, finish, delta(' stale', 'a')],
    expected: [['Final A', 'COMPLETED']]
  }
];

function web(initialTurn: ConversationTurn) {
  let turns = [initialTurn];
  const projection = createConversationProjectionService({
    currentWindow: () => ({ turns, nextCursor: null }),
    publishWindow: (page) => {
      turns = [...page.turns];
    },
    onRecentWindowOverflow: vi.fn(),
    limitHistory: (values) => [...values]
  });
  return {
    projection,
    items: () => {
      projection.flushPendingTextDeltas();
      return turns.flatMap((turn) => turn.items);
    }
  };
}

function replies(items: readonly { kind: string; status: string; payload: unknown }[]) {
  return items
    .filter((i) => i.kind === 'assistant_message')
    .map((i) => [(i.payload as { text: string }).text, i.status]);
}

// Replay the same normalized stream through Node, Hosted Watch and the segmented Workspace feed.
it.each(cases)('$name', ({ events, expected, expectedTool }) => {
  let turn: NodeConversationTurn = {
    ...initial,
    userItemId: null,
    model: null,
    effort: null,
    access: null,
    startedAt: null,
    completedAt: null
  };
  const hosted = web(initial);
  const workspace = web({ ...initial, id: 'turn:segment:0', segmentIndex: 0 });
  const queries = { getRun: vi.fn(), conversationTurnForRun: () => turn, progress: vi.fn() };
  for (const [index, change] of events.entries()) {
    const sequence = index + 1;
    const target = { ...owner, sequence, createdAt: sequence };
    const event = { ...change, ...target };
    turn = projectConversationEvent(
      turn,
      { sessionId: owner.sessionId, status: 'RUNNING' },
      event,
      false
    );
    hosted.projection.applyTurnEvent(
      target,
      change.eventType === 'text.delta' ? { delta: change.payload } : { item: change.payload }
    );
    const frame = projectWorkbenchPayload(queries, 'conversation', { event }) as
      { item?: unknown; delta?: unknown } | undefined;
    if (frame?.item) workspace.projection.mergeItem(owner.runId, frame.item, sequence, sequence);
    if (frame?.delta)
      workspace.projection.mergeTextDelta(owner.runId, frame.delta, sequence, sequence);
  }
  for (const [name, items] of Object.entries({
    Node: turn.items,
    Hosted: hosted.items(),
    Workspace: workspace.items()
  })) {
    expect.soft(replies(items), name).toEqual(expected);
    if (expectedTool)
      expect
        .soft(
          items.filter((i) => i.kind === 'tool_call'),
          name
        )
        .toMatchObject([expectedTool]);
  }
});
