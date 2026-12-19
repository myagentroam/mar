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
