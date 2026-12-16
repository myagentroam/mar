import { describe, expect, it } from 'vitest';
import type {
  NodeAgentRun,
  NodeConversationItem,
  NodeConversationTurn
} from '../../src/runtime-model.js';
import { projectConversationEvent } from '../../src/session/runtime/conversation-projection.js';
import { projectConversationWorkProcesses } from '../../src/session/runtime/work-process.js';
import {
  conversationSegmentIdentityForItem,
  conversationSegments
} from '../../src/service/conversation-segment-service.js';

const turnId = 'turn';
const sessionId = 'session';
const runId = 'run';

function item(id: string, kind: string, payload: unknown = {}): NodeConversationItem {
  return {
    id,
    kind,
    payload,
    sessionId,
    turnId,
    runId,
    parentItemId: null,
    sourceSequence: 1,
    revision: 0,
    status: 'COMPLETED',
    startedAt: 1,
    completedAt: 2
  };
}

function turn(items: readonly NodeConversationItem[]): NodeConversationTurn {
  return {
    id: turnId,
    sessionId,
    runId,
    items,
    status: 'RUNNING',
    userItemId: 'user',
    model: null,
    effort: null,
    access: null,
    startedAt: 1,
    completedAt: null
  };
}

const user = item('user', 'user_message', { text: 'Run the task' });
const before = item('before', 'tool_call', { toolName: 'before' });
const during = item('during', 'tool_call', { toolName: 'during' });
const after = item('after', 'tool_call', { toolName: 'after' });
const reply = item('reply', 'assistant_message', { text: 'Progress update' });
const compact = (payload: Record<string, unknown> = {}) =>
  item('compact', 'context_compaction', { summary: null, phase: 'COMPLETED', ...payload });

it('keeps a sent notification visible between collapsible work processes', () => {
  const notice = item('notice', 'tool_call', {
    toolPresentation: { kind: 'EXTENSION', name: 'sent_notification', data: { message: 'Review' } }
  });
  const projected = projectConversationWorkProcesses(turn([user, before, notice, after]));
  expect(projected.items[2]?.processGroup).toBeUndefined();
  expect(projected.items[3]?.processGroup?.isStart).toBe(true);
  expect(projected.items[3]?.processGroup?.id).not.toBe(projected.items[1]?.processGroup?.id);
});

describe('Compact work process projection', () => {
  it.each(['BACKGROUND', 'BLOCKING', undefined])(
    'keeps the prefix identity and splits the tail only on %s compaction completion',
    (mode) => {
      const source = compact({ mode, anchorItemId: before.id });
      const running = {
        ...source,
        status: 'IN_PROGRESS',
        payload: { ...(source.payload as object), phase: 'STARTED' }
      };
      const live = projectConversationWorkProcesses(turn([user, before, running, during]));
      const history = projectConversationWorkProcesses({
        ...turn([user, before, during, source, after]),
        runId: null
      });
      const id = live.items[1]?.processGroup?.id;
      expect(id).toBeDefined();
      expect(live.items.map((record) => record.processGroup)).toEqual([
        undefined,
        { id, isStart: true },
        undefined,
        { id }
      ]);
      expect(history.items.map(({ id }) => id)).toEqual([
        user.id,
        before.id,
        during.id,
        source.id,
        after.id
      ]);
      expect(history.items.find((record) => record.id === before.id)?.processGroup).toEqual({
        id,
        isStart: true
      });
      expect(history.items.find((record) => record.id === during.id)?.processGroup).toEqual({ id });
      expect(history.items.find((record) => record.id === source.id)?.processGroup).toBeUndefined();
      const tail = history.items.find((record) => record.id === after.id)?.processGroup;
      expect(tail).toMatchObject({ isStart: true });
      expect(tail?.id).not.toBe(id);
      expect(projectConversationWorkProcesses(live)).toBe(live);
    }
  );

  it('does not create an empty work process for a leading compaction', () => {
    const source = compact({ trigger: 'AUTOMATIC' });
    const projected = projectConversationWorkProcesses(turn([user, source, after]));
    expect(projected.items[2]?.processGroup).toMatchObject({ isStart: true });
    expect(projected.items[1]?.processGroup).toBeUndefined();
    expect(projectConversationWorkProcesses(projected)).toBe(projected);
    const separated = projectConversationWorkProcesses(turn([user, source, reply, after]));
    expect(separated.items[1]?.processGroup).toBeUndefined();
  });

  it('does not pull new derived work back across an installed compaction', () => {
    const derived = { ...item('derived', 'file_change'), parentItemId: before.id };
    const projected = projectConversationWorkProcesses(turn([user, before, compact(), derived]));
    expect(projected.items[3]?.processGroup).toMatchObject({ isStart: true });
    expect(projected.items[3]?.processGroup?.id).not.toBe(projected.items[1]?.processGroup?.id);
  });

  it('does not regroup a manual command or merge work across a real reply', () => {
    const manual = compact({ trigger: 'MANUAL', mode: 'BLOCKING', anchorItemId: before.id });
    expect(
      conversationSegments({ ...turn([manual]), userItemId: null })[0]?.items[0]?.processGroup
    ).toBeUndefined();
    const source = turn([user, before, reply, compact(), after]);
    const segments = conversationSegments(source);
    const [prefix, tail] = segments;
    expect(prefix?.items.map(({ id }) => id)).toEqual([user.id, before.id, reply.id, 'compact']);
    expect(tail?.items.map(({ id }) => id)).toEqual([after.id]);
    expect(prefix?.items[3]?.processGroup).toBeUndefined();
    expect(prefix?.items[1]?.processGroup?.id).not.toBe(tail?.items[0]?.processGroup?.id);
    expect(conversationSegmentIdentityForItem(source, 'compact', 'context_compaction').index).toBe(
      0
    );
    expect(conversationSegmentIdentityForItem(source, after.id, after.kind).index).toBe(1);
  });

  it('does not finish a streaming reply or create a second one on compaction', () => {
    const run = { id: runId, sessionId } as NodeAgentRun;
    const active = { ...reply, status: 'IN_PROGRESS', completedAt: null };
    const duringCompact = projectConversationEvent(
      turn([user, active]),
      run,
      {
        runId,
        sequence: 2,
        createdAt: 2,
        eventType: 'conversation.item',
        payload: {
          itemId: 'compact',
          kind: 'context_compaction',
          status: 'COMPLETED',
          payload: compact().payload
        }
      },
      false
    );
    expect(duringCompact.items[1]).toMatchObject({ id: reply.id, status: 'IN_PROGRESS' });
    const afterCompact = projectConversationEvent(
      duringCompact,
      run,
      {
        runId,
        sequence: 3,
        createdAt: 3,
        eventType: 'text.delta',
        payload: { text: ' continues' }
      },
      false
    );
    expect(afterCompact.items.filter(({ kind }) => kind === 'assistant_message')).toMatchObject([
      { id: reply.id, status: 'IN_PROGRESS', payload: { text: 'Progress update continues' } }
    ]);
  });

  it.each(['IN_PROGRESS', 'COMPLETED'])(
    'does not replace the finished Segment timestamp with %s compaction',
    (status) => {
      const maintenance = {
        ...compact({ trigger: 'AUTOMATIC' }),
        status,
        startedAt: 10,
        completedAt: status === 'COMPLETED' ? 11 : null
      };
      const [prefix, tail] = conversationSegments(
        turn([user, before, reply, maintenance, { ...after, startedAt: 12 }])
      );
      expect(prefix).toMatchObject({ status: 'SUCCEEDED', completedAt: reply.completedAt });
      expect(prefix?.items.at(-1)?.id).toBe(maintenance.id);
      expect(tail).toMatchObject({ startedAt: 12, completedAt: null });
    }
  );

  it('uses the first work timestamp but preserves the time of a standalone Compact', () => {
    const automatic = { ...compact({ trigger: 'AUTOMATIC' }), startedAt: 10 };
    const work = { ...after, startedAt: 12 };
    expect(conversationSegments(turn([automatic, work]))[0]?.startedAt).toBe(12);
    const manual = { ...compact({ trigger: 'MANUAL' }), startedAt: 10, completedAt: 11 };
    expect(conversationSegments({ ...turn([manual]), completedAt: 11 })[0]).toMatchObject({
      startedAt: 10,
      completedAt: 11
    });
  });
});
