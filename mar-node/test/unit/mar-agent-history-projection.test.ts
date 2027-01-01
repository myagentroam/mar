import { serializeComposerTag, conversationItemSchema } from '@myagentroam/protocol';
import type { AgentEvent, AgentSessionHistoryEntry } from '@myagentroam/agent';
import { describe, expect, it } from 'vitest';
import { projectMarAgentHistory } from '../../src/runner/mar-agent/history-projection.js';
import type { NodeAgentSession } from '../../src/session/contracts.js';

const session = {
  id: 'session',
  runner: 'mar-agent',
  modelId: null,
  effort: null,
  access: null
} as NodeAgentSession;

describe('MAR Agent history projection', () => {
  it('binds only unambiguous registered images to their original file positions', () => {
    const names = ['same.png', 'notes.txt', 'same.png', 'large.png', 'last.png'];
    const text = serializeComposerTag('mar_attachments', {
      files: names.map((name, index) => ({
        name,
        mime: index === 1 ? 'text/plain' : 'image/png',
        path: 'mar-attachment://conversation/file' + index
      }))
    });
    function project(inputs: string[]) {
      const images = inputs.map((name) => ({
        name,
        mimeType: 'image/png',
        byteSize: 3,
        readable: true
      }));
      const turn = projectMarAgentHistory(
        session,
        [
          {
            kind: 'user',
            sequence: 1,
            timestamp: '2026-08-31T00:00:00.000Z',
            sessionId: 'session',
            executionId: 'exec',
            turnId: 'turn',
            text,
            images
          }
        ],
        {
          registerInputImages: () =>
            images.map(({ name }, i) => ({
              name,
              mime: 'image/png',
              runId: 'native-history:session',
              imageRef: 'reader:' + i
            }))
        }
      )[0]!;
      return conversationItemSchema.parse(turn.items[0]).payload;
    }
    expect(project(['same.png', 'same.png', 'last.png'])).toMatchObject({
      text,
      attachmentFileIndexes: [0, 2, 4]
    });
    expect(project(['same.png', 'last.png'])).toMatchObject({ attachmentFileIndexes: [null, 4] });
    expect(project(['missing.png'])).not.toHaveProperty('attachmentFileIndexes');
  });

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

  it.each([
    [{}, 'CODE', 'observe.text(42)', true],
    [{ code: 'submitted()' }, 'CODE', 'submitted()', false],
    ['submitted()', 'CODE', 'submitted()', false],
    [{}, 'SHELL', '{}', false]
  ] as const)(
    'replays code from the start input or its paired CODE source (%j, %s)',
    (input, kind, command, truncated) => {
      const call = { toolName: 'run_code', callId: 'cell' };
      const turns = projectMarAgentHistory(session, [
        entry({ ...eventBase(1, 'code-turn'), ...call, type: 'tool.started', input }),
        entry({
          ...eventBase(2, 'code-turn'),
          ...call,
          type: 'tool.completed',
          summary: '42',
          data: {
            cellId: 'c_123456789abc',
            status: 'completed',
            executionSource: { kind, text: 'observe.text(42)', truncated: true }
          }
        })
      ]);
      expect(turns[0]?.items).toHaveLength(1);
      const payload = turns[0]!.items[0]!.payload;
      expect(payload).toMatchObject({ command });
      if (truncated)
        expect(payload).toHaveProperty('toolPresentation.execution.truncation.input', true);
      else expect(payload).not.toHaveProperty('toolPresentation.execution.truncation.input');
    }
  );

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

  it('places Compact at installation, not at speculative generation or its anchor', () => {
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
      message(3, 'turn', 'before-install', 'Work during generation'),
      entry({
        ...eventBase(4, 'turn'),
        type: 'context.compacting',
        compactionId: 'compact',
        async: true,
        stage: 'READY'
      }),
      entry({
        ...eventBase(5, 'turn'),
        type: 'context.compacted',
        compactionId: 'compact',
        retainedContext: true,
        async: true,
        anchor: { kind: 'message', id: 'anchor' }
      }),
      message(6, 'turn', 'after-install', 'Work after installation')
    ]);

    expect(turn?.items.map(({ id }) => id)).toEqual([
      'mar-agent-message:anchor',
      'mar-agent-message:before-install',
      'mar-agent-compact:compact',
      'mar-agent-message:after-install'
    ]);
    const compact = turn?.items[2];
    expect(compact).toMatchObject({ status: 'COMPLETED', startedAt: 5_000, completedAt: 5_000 });
    expect(compact?.payload).toEqual({
      phase: 'COMPLETED',
      summary: null,
      mode: 'BACKGROUND',
      anchorItemId: 'mar-agent-message:anchor',
      retainedContext: true
    });
  });

  it.each([
    { stage: 'WAITING', installedMode: 'BACKGROUND', async: true },
    { stage: undefined, installedMode: 'BLOCKING', async: undefined }
  ] as const)(
    'reuses the blocking item at installation (stage=$stage)',
    ({ stage, installedMode, async }) => {
      const [turn] = projectMarAgentHistory(session, [
        entry({
          ...eventBase(1, 'turn'),
          type: 'context.compacting',
          compactionId: 'compact',
          async: false,
          anchor: { kind: 'message', id: 'earlier-message' },
          ...(stage === undefined ? {} : { stage })
        }),
        message(2, 'turn', 'before-install', 'Work before installation'),
        entry({
          ...eventBase(3, 'turn'),
          type: 'context.compacted',
          compactionId: 'compact',
          ...(async === undefined ? {} : { async })
        }),
        message(4, 'turn', 'after-install', 'Work after installation')
      ]);

      expect(turn?.items.map(({ id }) => id)).toEqual([
        'mar-agent-message:before-install',
        'mar-agent-compact:compact',
        'mar-agent-message:after-install'
      ]);
      expect(turn?.items[1]).toMatchObject({
        status: 'COMPLETED',
        startedAt: 1_000,
        completedAt: 3_000,
        payload: {
          phase: 'COMPLETED',
          mode: installedMode,
          anchorItemId: 'mar-agent-message:earlier-message'
        }
      });
    }
  );

  it('projects a prepared summary installed in a later turn only at installation', () => {
    const [prefix, installed] = projectMarAgentHistory(session, [
      message(1, 'prefix', 'prefix-message', 'Earlier work'),
      entry({
        ...eventBase(2, 'prefix'),
        type: 'context.compacting',
        compactionId: 'compact',
        stage: 'READY',
        async: true
      }),
      message(3, 'current', 'before-install', 'Current work'),
      entry({
        ...eventBase(4, 'current'),
        type: 'context.compacted',
        compactionId: 'compact',
        async: true,
        anchor: { kind: 'message', id: 'prefix-message' }
      })
    ]);
    expect(prefix?.items.map(({ id }) => id)).toEqual(['mar-agent-message:prefix-message']);
    expect(installed?.items.map(({ id }) => id)).toEqual([
      'mar-agent-message:before-install',
      'mar-agent-compact:compact'
    ]);
  });

  it('settles an unresolved wait at execution completion without treating it as an installation', () => {
    const [turn] = projectMarAgentHistory(session, [
      entry({
        ...eventBase(1, 'turn'),
        type: 'context.compacting',
        compactionId: 'compact',
        stage: 'WAITING',
        async: false
      }),
      message(2, 'turn', 'reply', 'No summary was installed'),
      entry({ ...eventBase(3, 'turn'), type: 'execution.completed' })
    ]);

    expect(turn?.status).toBe('SUCCEEDED');
    expect(turn?.items[0]).toMatchObject({
      id: 'mar-agent-compact:compact',
      status: 'COMPLETED',
      completedAt: 3_000,
      payload: { phase: 'STARTED' }
    });
  });

  it('restores the explicit Compact command origin only for its own execution', () => {
    const [manual, unknown] = projectMarAgentHistory(session, [
      entry({ ...eventBase(1, 'manual'), type: 'execution.started', mode: 'compact' }),
      entry({ ...eventBase(2, 'manual'), type: 'context.compacted', compactionId: 'manual' }),
      entry({ ...eventBase(3, 'unknown'), type: 'context.compacted', compactionId: 'unknown' })
    ]);
    expect(manual?.items[0]?.payload).toMatchObject({ trigger: 'MANUAL' });
    expect(unknown?.items[0]?.payload).not.toHaveProperty('trigger');
  });
});

function message(
  sequence: number,
  turnId: string,
  itemId: string,
  text: string
): AgentSessionHistoryEntry {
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

function entry(event: AgentEvent): AgentSessionHistoryEntry {
  return { kind: 'event', sequence: event.sequence, event };
}
