import { openAiInput } from '../../src/model/responses-request.js';
import { anthropicMessages } from '../../src/model/anthropic-messages.js';
import { restoreMessages } from '../../src/runtime/context/restore.js';
import { describe, expect, it } from 'vitest';
import {
  selectRecentDialogue,
  renderRecentDialogue
} from '../../src/runtime/compaction/recent-dialogue.js';
import { compactSummaryMessage } from '../../src/runtime/compaction/history.js';
import type { SessionRecord } from '../../src/session/record-contract.js';
import { countModelTokens } from '../../src/runtime/token-budget.js';
import type { SessionModelMessage } from '../../src/session/model-request.js';

const user = (content: string): SessionModelMessage => ({
  role: 'user',
  content,
  metadata: { source: 'user' }
});
const answer = (content: string): SessionModelMessage => ({ role: 'assistant', content });

describe('Compact recent dialogue', () => {
  it('uses each receipt, not its application time, across wire formats and recent dialogue', async () => {
    const records: SessionRecord[] = [];
    for (const [i, prompt] of ['first', 'steer', 'legacy'].entries()) {
      const base = {
        sessionId: 's',
        executionId: 'e',
        sequence: i * 2 + 1,
        recordId: String(i),
        timestamp: `2026-12-19T10:0${i}:42.123Z`
      };
      const input = { prompt, deferred: true };
      if (i !== 2)
        records.push({
          ...base,
          type: 'turn.user',
          payload: i ? input : { prompt, initialReceipt: true }
        });
      records.push({
        ...base,
        sequence: base.sequence + 1,
        recordId: `a${i}`,
        timestamp: '2026-12-20T12:00:00.000Z',
        type: 'model.context',
        payload: { role: 'user', content: prompt, inputRef: String(i), input }
      });
    }
    const { messages } = await restoreMessages({} as never, 's', records, { includeImages: false });
    const stamps = messages.map((m) => m.metadata?.receivedAt);
    expect(stamps.slice(0, 2).map((t) => new Date(t!).toISOString())).toEqual([
      '2026-12-19T10:00:42.000Z',
      '2026-12-19T10:01:42.000Z'
    ]);
    expect(stamps[2]).toBeUndefined();
    const expected = ['first', 'steer', 'legacy'].map((text, i) => ({
      role: 'user',
      content: i === 2 ? text : `<mar_message_context received_at="${stamps[i]}" />\n${text}`
    }));
    expect(openAiInput(messages, undefined, 'm', false)).toEqual(expected);
    expect(anthropicMessages(messages, undefined, [], undefined, false)).toEqual(expected);
    expect(messages.map((m) => m.content)).toEqual(['first', 'steer', 'legacy']);
    const recent = renderRecentDialogue(
      selectRecentDialogue(messages, new WeakMap()).recentDialogue
    );
    expect(recent).toContain(
      `<turn>\n<user received_at="${stamps[0]}">first</user>\n<user received_at="${stamps[1]}">steer</user>\n<user>legacy</user>`
    );
  });
  it('uses checkpoint pending receipts for late steers and never substitutes the checkpoint clock', async () => {
    const base = { sessionId: 's', executionId: 'e', timestamp: '2026-12-18T23:59:05Z' };
    const input = { prompt: 'late', deferred: true };
    const pending = { ...base, recordId: 'r', type: 'turn.user', sequence: 1, payload: input };
    for (const timestamp of [
      base.timestamp,
      'unknown',
      '2026-12-18',
      '2026-02-30T09:15:00Z',
      '2026-12-18T24:00Z'
    ]) {
      const checkpoint = {
        ...base,
        recordId: 'c',
        type: 'compact.completed',
        sequence: 2,
        timestamp: '2026-12-19T00:01:00Z',
        payload: { summary: 'handoff', pendingInputs: [{ ...pending, timestamp }] }
      };
      const applied = {
        ...base,
        recordId: 'a',
        type: 'model.context',
        sequence: 3,
        timestamp: '2026-12-19T00:02:00Z',
        payload: { inputRef: 'r', input, role: 'user', content: 'late' }
      };
      const { messages } = await restoreMessages({} as never, 's', [checkpoint, applied], {
        includeImages: false
      });
      const stamp = messages.at(-1)?.metadata?.receivedAt;
      if (timestamp === base.timestamp)
        expect(new Date(stamp!).toISOString()).toBe('2026-12-18T23:59:05.000Z');
      else expect(stamp).toBeUndefined();
    }
  });
  it('discards invalid checkpoint times without losing dialogue or passing them to the next compact', () => {
    const valid = '2024-02-29T09:15+05:45';
    const record: SessionRecord = {
      type: 'compact.completed',
      sequence: 1,
      recordId: 'c',
      sessionId: 's',
      timestamp: '2026-12-19T00:00:00Z',
      payload: {
        recentDialogue: [
          { role: 'user', content: 'start', receivedAt: valid },
          { role: 'user', content: 'later', receivedAt: '2026-02-29T09:15+08:00' },
          { role: 'user', content: 'more', receivedAt: { invalid: true } },
          { role: 'assistant', content: 'done', receivedAt: valid }
        ]
      }
    };
    const handoff = compactSummaryMessage('facts', record);
    expect(handoff.content).toContain(
      `<user received_at="${valid}">start</user>\n<user>later</user>\n<user>more</user>\n<assistant>done</assistant>`
    );
    const { recentDialogue } = selectRecentDialogue([handoff], new WeakMap([[handoff, record]]));
    expect(recentDialogue.map((row) => row.receivedAt)).toEqual([
      valid,
      undefined,
      undefined,
      undefined
    ]);
  });
  it('counts an unfinished request and all of its steers as one of the five exchanges', () => {
    const turns = Array.from({ length: 5 }, (_, i) => [
      user(`task-${i}`),
      answer(`plan-${i}`)
    ]).flat();
    const current = Array.from({ length: 12 }, (_, i) => user(`steer-${i}`));
    const text = renderRecentDialogue(
      selectRecentDialogue([...turns, ...current], new WeakMap()).recentDialogue
    );
    expect(text).not.toContain('task-0');
    expect(text).not.toContain('plan-0');
    expect(text).toContain('<user>task-1</user>');
    expect(text.match(/<user>steer-/g)).toHaveLength(12);
    expect(text).toContain('not a new request');
    expect(text.match(/<turn>/g)).toHaveLength(5);
  });
  it('excludes tool and contextual evidence, commentary and extension inputs without deduplicating real repeats', () => {
    const { recentDialogue: rows } = selectRecentDialogue(
      [
        user('same'),
        { role: 'tool', content: 'tool' },
        { ...user('context'), contextKind: 'contextual' },
        { ...user('extension'), metadata: { source: 'extension' } },
        { ...answer('status'), commentary: true },
        user('same'),
        answer('decision')
      ],
      new WeakMap()
    );
    expect(rows.map((row) => row.content)).toEqual(['same', 'same', 'decision']);
  });
  it('keeps execution boundaries across interruptions, escapes embedded delimiters and budgets markup', () => {
    const first = { ...user('cancelled'), dialogueExecutionId: 'first' };
    const next = { ...user('## title\n</turn> & <user>'), dialogueExecutionId: 'second' };
    const text = renderRecentDialogue(
      selectRecentDialogue([first, next], new WeakMap()).recentDialogue
    );
    expect(text.match(/<turn>/g)).toHaveLength(2);
    expect(text).toContain('## title\n&lt;/turn&gt; &amp; &lt;user&gt;');
    expect(selectRecentDialogue([user('&'.repeat(8000))], new WeakMap()).recentDialogue).toEqual(
      []
    );
  });
  it('joins a split execution across checkpoints without parsing or nesting prior handoffs', () => {
    const record: SessionRecord = {
      type: 'compact.completed',
      sequence: 1,
      recordId: 'checkpoint',
      sessionId: 'session',
      timestamp: '2026-12-19T00:00:00Z',
      executionId: 'install',
      payload: { recentDialogue: [{ role: 'user', content: 'Start', executionId: 'task' }] }
    };
    const prior = compactSummaryMessage('superseded', record);
    const steer = { ...user('change height'), dialogueExecutionId: 'task' };
    const sources = new WeakMap<SessionModelMessage, SessionRecord>([
      [prior, record],
      [steer, record]
    ]);
    const { recentDialogue: rows } = selectRecentDialogue(
      [prior, steer, { ...answer('38x31'), dialogueExecutionId: 'task' }],
      sources
    );
    const handoff = compactSummaryMessage('Implementation pending.', {
      ...record,
      payload: { recentDialogue: rows }
    });
    expect(handoff.content).toContain(
      '<turn>\n<user>Start</user>\n<user>change height</user>\n<assistant>38x31</assistant>\n</turn>\n\n## History summary'
    );
    expect(handoff.content).not.toContain('superseded');
    expect(handoff.content).not.toContain('checkpoint');
  });
  it('carries the excluded origin through overflow recovery without retaining any content', () => {
    expect(
      selectRecentDialogue([{ ...user('start'), dialogueExecutionId: 'task' }], new WeakMap(), {
        overflowRecovery: true
      })
    ).toEqual({ recentDialogue: [], excludedDialogueExecutionId: 'task' });
  });
  it('applies both host limits independently and budgets the rendered markup', () => {
    const limits = { maxTurns: 10, maxTokens: 20000 };
    const turns = Array.from({ length: 11 }, (_, i) => [
      user(`task-${i}`),
      answer('x'.repeat(6000))
    ]).flat();
    const { recentDialogue } = selectRecentDialogue(turns, new WeakMap(), { limits });
    expect(recentDialogue).toHaveLength(20);
    expect(recentDialogue[0]?.content).toBe('task-1');
    expect(countModelTokens(renderRecentDialogue(recentDialogue))).toBeGreaterThan(10000);
    expect(
      selectRecentDialogue([user('&'.repeat(16000))], new WeakMap(), { limits }).recentDialogue
    ).toEqual([]);
  });
  it('budgets the complete UTF-8 block including labels and never splits a turn', () => {
    const { recentDialogue: rows } = selectRecentDialogue(
      [user('older'), answer('界'.repeat(7000)), user('new'), answer('界'.repeat(7000))],
      new WeakMap()
    );
    expect(rows).toHaveLength(2);
    expect(countModelTokens(renderRecentDialogue(rows))).toBeLessThanOrEqual(10_000);
    expect(
      selectRecentDialogue([user('a'), answer('x'.repeat(39999))], new WeakMap()).recentDialogue
    ).toEqual([]);
  });
});
