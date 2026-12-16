import { expect, it } from 'vitest';
import {
  readMemoryPage,
  MemoryRecallChannel,
  memoryTools
} from '../../src/runner/mar-agent/memory-tools.js';
import { projectPreparedExecution } from '../../src/service/node-prepared-execution.js';
import type { AgentSessionHistoryEntry } from '@myagentroam/agent';
import { randomUUID } from 'node:crypto';
function user(sequence: number, text: string): AgentSessionHistoryEntry {
  return {
    kind: 'user',
    sessionId: 's',
    turnId: 'turn',
    executionId: 'e',
    sequence,
    historyRecordId: `rec:${sequence}`,
    clientMessageId: `c${sequence}`,
    timestamp: new Date(0).toISOString(),
    text
  };
}
it('reads bounded increment across SDK history pages without subsequent messages', async () => {
  const read = async (cursor?: string) =>
    cursor
      ? { entries: [user(1, 'earlier'), user(2, 'first')] }
      : { entries: [user(3, 'second'), user(4, 'future')], nextCursor: '3' };
  const page = await readMemoryPage(read, {
    kind: 'learn',
    conversationId: 'c',
    position: 'c1',
    upper: 'c3'
  });
  expect(page.messages.map((x) => x.text)).toEqual(['first', 'second']);
  expect(page.position).toBe('c3');
  const recall = await readMemoryPage(read, {
    kind: 'recall',
    conversationId: 'c',
    refs: ['rec:2']
  });
  expect(recall.messages.map((x) => x.text)).toEqual(['first']);
});
it('does not drop the tail of an oversized first message', async () => {
  const text = 'a'.repeat(23999) + '🌱' + 'b'.repeat(30000);
  const read = async () => ({ entries: [user(1, text)] });
  let position = '#start:c1';
  let content = '';
  for (let i = 0; i < 3; i++) {
    const page = await readMemoryPage(read, {
      kind: 'learn',
      conversationId: 'c',
      position,
      upper: 'c1'
    });
    position = page.position;
    expect(page.messages[0]?.id).toBe('rec:1');
    content += page.messages[0]!.text;
  }
  expect(position).toBe('c1');
  expect(content).toBe(text);
});
it('never accepts memory in an operation body, or projects it to a workspace', () => {
  const memory = { summary: 'private', progressId: randomUUID(), recallId: randomUUID() };
  expect(
    projectPreparedExecution(
      'conversation.runtime.message',
      { __memory: memory },
      undefined,
      undefined
    )
  ).not.toHaveProperty('__memory');
  expect(projectPreparedExecution('session.message', {}, { memory }, undefined)).not.toHaveProperty(
    '__memory'
  );
  expect(
    projectPreparedExecution('conversation.runtime.message', {}, { memory }, undefined)
  ).toHaveProperty('__memory', memory);
});
it('does not dispatch invalid recall queries and releases pending calls on disconnect', async () => {
  let calls = 0;
  const ch = new MemoryRecallChannel(() => String(++calls));
  const signal = new AbortController().signal;
  await expect(ch.recall('key', { keywords: [], userId: 5 }, signal)).rejects.toThrow();
  expect(calls).toBe(0);
  const result = ch.recall('key', { keywords: ['test'] }, signal);
  ch.close();
  await expect(result).rejects.toThrow('MEMORY_UNAVAILABLE');
});

it('resumes from the new input when rollback removed the previous anchor', async () => {
  const read = async () => ({ entries: [user(1, 'old'), user(3, 'new')] });
  const page = await readMemoryPage(read, {
    kind: 'learn',
    conversationId: 'c',
    position: 'c2',
    upper: 'c3'
  });
  expect(page.messages.map((x) => x.text)).toEqual(['new']);
  await expect(
    readMemoryPage(read, { kind: 'learn', conversationId: 'c', position: 'c1', upper: 'missing' })
  ).rejects.toThrow('CONVERSATION_MEMORY_BOUNDARY_UNAVAILABLE');
});
it('keeps both new inputs across pages after rollback, excluding the retained history', async () => {
  const page = await readMemoryPage(
    async (cursor) =>
      cursor
        ? { entries: [user(1, 'old'), user(3, 'first')] }
        : { entries: [user(4, 'second')], nextCursor: 'older' },
    { kind: 'learn', conversationId: 'c', position: '#start:c3', upper: 'c4' }
  );
  expect(page.messages.map((m) => m.text)).toEqual(['first', 'second']);
  expect(page.position).toBe('c4');
});

it('omits oversized unlocated evidence and rejects ranges outside the original message', async () => {
  const read = async () => ({ entries: [user(1, 'x'.repeat(2000))] });
  const query = { kind: 'recall' as const, conversationId: 'c', refs: ['rec:1'] };
  expect((await readMemoryPage(read, query)).messages).toEqual([]);
  expect(
    (await readMemoryPage(read, { ...query, ranges: [{ id: 'rec:1', start: 1500, end: 2100 }] }))
      .messages
  ).toEqual([]);
});

it('does not expose recall to a child session', () => {
  const tools = memoryTools('root', 'key', async () => ({ results: [] }));
  for (const sessionId of ['root', 'child'])
    expect(
      tools.isToolAvailable?.('memory_recall', { sessionId, executionId: 'e', modelId: 'm' })
    ).toBe(sessionId === 'root');
});

it('treats a client ID resembling a start marker as an exclusive boundary', async () => {
  const anchor = { ...user(2, 'processed'), clientMessageId: 'start:c1' };
  const page = await readMemoryPage(
    async () => ({ entries: [user(1, 'old'), anchor, user(3, 'new')] }),
    { kind: 'learn', conversationId: 'c', position: 'start:c1', upper: 'c3' }
  );
  expect(page.messages.map((m) => m.text)).toEqual(['new']);
});

it('finishes a trailing answer across pages without replaying the previous answer', async () => {
  const answer = (sequence: number, text: string) =>
    ({
      kind: 'event',
      sequence,
      historyRecordId: 'rec:' + sequence,
      event: {
        type: 'message.completed',
        phase: 'final_answer',
        timestamp: new Date(0).toISOString(),
        text
      }
    }) as AgentSessionHistoryEntry;
  const read = async () => ({
    entries: [user(1, 'first'), answer(2, 'x'.repeat(25000)), user(3, 'second')]
  });
  let position = '#start:c1';
  const next = async (upper: string) => {
    const page = await readMemoryPage(read, {
      kind: 'learn',
      conversationId: 'c',
      position,
      upper
    });
    position = page.position;
    return page.messages.map((m) => m.text.length);
  };
  expect(await next('c1')).toEqual([5]);
  expect(await next('c1')).toEqual([24000]);
  expect(await next('c1')).toEqual([1000]);
  expect(position).toBe('c1');
  expect(await next('c3')).toEqual([6]);
});

it.each([24000, 24001])('retains the next record after a %i-character input', async (length) => {
  const text = 'x'.repeat(length);
  const read = async () => ({ entries: [user(1, text), user(2, 'tail')] });
  const request = { kind: 'learn' as const, conversationId: 'c', upper: 'c2' };
  const first = await readMemoryPage(read, { ...request, position: '#start:c1' });
  expect(first.position).not.toBe('c2');
  const second = await readMemoryPage(read, { ...request, position: first.position });
  expect(second.position).toBe('c2');
  expect(
    [...first.messages, ...second.messages].map((m) => m.text).join('') === text + 'tail'
  ).toBe(true);
});

it('checks the user bound on an older SDK page before returning an answer continuation', async () => {
  const answer = {
    kind: 'event',
    sequence: 2,
    historyRecordId: 'rec:2',
    event: {
      type: 'message.completed',
      phase: 'final_answer',
      timestamp: new Date(0).toISOString(),
      text: 'abc'
    }
  } as AgentSessionHistoryEntry;
  const read = async (cursor?: string) =>
    cursor ? { entries: [user(1, 'question')] } : { entries: [answer], nextCursor: '2' };
  const request = {
    kind: 'learn' as const,
    conversationId: 'c',
    position: '#part:1:rec:2',
    upper: 'c1'
  };
  expect((await readMemoryPage(read, request)).messages.map((m) => m.text)).toEqual(['bc']);
  await expect(readMemoryPage(read, { ...request, upper: 'missing' })).rejects.toThrow(
    'CONVERSATION_MEMORY_BOUNDARY_UNAVAILABLE'
  );
});
