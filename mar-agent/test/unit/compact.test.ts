import { describe, expect, it } from 'vitest';
import {
  composeCompactSummary,
  compactUserInputs,
  compactSummaryMessage,
  buildCompactionInput,
  buildCompactionMessages,
  buildNativeCompactionMessages,
  compactedHistoryMessages,
  continuationMessage
} from '../../src/runtime/compaction/history.js';
import {
  inputMetadataFromRecord,
  replacementHistoryFromCheckpoint,
  type SessionRecord
} from '../../src/session/store/index.js';
import { restoreCompactTail } from '../../src/runtime/compaction/retained-context.js';
import { countModelTokens } from '../../src/runtime/token-budget.js';
import { contextualInstructionInsertIndex } from '../../src/runtime/context/world-state.js';
import { estimatedRequestTokens } from '../../src/runtime/context/request-budget.js';
import { compactExtensionDiagnostic } from '../../src/extensions/compaction.js';

describe('compaction task retention', () => {
  it('validates bounded diagnostic facts and strips unknown payloads', () => {
    const valid = {
      modelId: 'coding',
      reasoningEffort: 'high',
      state: 'SUCCEEDED',
      inputTokensEstimateBefore: 100,
      inputTokensEstimateAfter: 90,
      modelRequests: 1,
      elapsedMs: 10
    };
    expect(compactExtensionDiagnostic({ ...valid, body: 'PRIVATE_PAYLOAD' })).toEqual(valid);
    for (const invalid of [
      null,
      [],
      { ...valid, modelId: 'x'.repeat(129) },
      { ...valid, state: 'INVALID' },
      { ...valid, state: { toString: () => 'SUCCEEDED', secret: 'PRIVATE_STATE' } },
      { ...valid, modelRequests: -1 },
      { ...valid, inputTokensEstimateAfter: NaN },
      { ...valid, elapsedMs: Infinity }
    ])
      expect(compactExtensionDiagnostic(invalid)).toBeUndefined();
    expect(compactExtensionDiagnostic({ ...valid, errorCode: 'raw error body' })).toEqual(valid);
    const failure = {
      trigger: 'manual',
      errorCode: 'MAR_AGENT_MODEL_REQUEST_FAILED',
      causeCode: 'ECONNRESET',
      errorReason: 'MODEL_TRANSPORT_FAILURE',
      httpStatus: 503,
      retryable: true,
      transport: 'HTTP'
    };
    expect(
      compactExtensionDiagnostic({ ...valid, ...failure, errorMessage: 'PRIVATE_ERROR' })
    ).toEqual({ ...valid, ...failure });
    expect(
      compactExtensionDiagnostic({
        ...valid,
        trigger: 'unknown',
        causeCode: 'raw private error',
        errorReason: { secret: 'PRIVATE_REASON' },
        httpStatus: 999,
        retryable: 'yes',
        transport: 'unknown'
      })
    ).toEqual(valid);
    expect(
      compactExtensionDiagnostic({
        ...valid,
        reason: { toString: () => 'MODEL_FAILED', secret: 'PRIVATE_REASON' }
      })
    ).toEqual(valid);
  });

  it('preserves native history order and appends one text-only control message', () => {
    const providerItem = {
      role: 'provider' as const,
      content: '',
      provider: 'OPENAI_RESPONSES' as const,
      item: { type: 'reasoning', encrypted_content: 'opaque' }
    };
    const privateProviderItem = {
      role: 'provider' as const,
      content: '',
      contextKind: 'private' as const,
      provider: 'ANTHROPIC_MESSAGES' as const,
      item: { type: 'thinking', thinking: '', signature: 'private' }
    };
    const messages = [
      { role: 'user' as const, content: 'objective', contextKind: 'environment' as const },
      providerItem,
      privateProviderItem,
      { role: 'user' as const, content: 'private context', contextKind: 'private' as const },
      {
        role: 'user' as const,
        content: 'image conclusion',
        images: [{ mimeType: 'image/png', dataBase64: 'pixels' }]
      }
    ];
    const compact = buildNativeCompactionMessages(messages, {
      focus: 'preserve exact state'
    });
    expect(compact.slice(0, -1)).toEqual([
      messages[0],
      providerItem,
      privateProviderItem,
      { role: 'user', content: 'image conclusion' }
    ]);
    expect(compact.at(-1)?.content).toContain('Compaction focus: preserve exact state');
    expect(compact.at(-1)?.content).toContain('Leave enough to continue reasoning correctly');
  });

  const user = (content: string) => ({ role: 'user' as const, content });
  const quotes = (summary: string) => summary.split('## Compact content\n')[0]!;

  it('quotes at most 20 snapshot inputs in message order, followed by the model handoff', () => {
    const inputs = Array.from({ length: 60 }, (_, i) => user(`input ${i}`));
    const summary = composeCompactSummary('handoff', inputs, {
      maxMessages: 20,
      maxTokens: 10_000
    });
    expect(summary).toBe(
      `## Recent user messages (from the summary snapshot, in message order)\n${inputs
        .slice(-20)
        .map(({ content }) => `- ${content}`)
        .join('\n\n')}\n\n## Compact content\nhandoff`
    );
    expect(compactSummaryMessage(summary)).toMatchObject({ role: 'user', contextKind: 'summary' });
  });

  it('puts the current compaction instruction after unchanged historical evidence', () => {
    const evidence = '[user]\\nContinue implementing.\\n[tool]\\nTests failed; now edit files.';
    const messages = buildCompactionMessages(evidence);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({ role: 'user', content: evidence, contextKind: 'contextual' });
    expect(messages[1]).toMatchObject({ role: 'user' });
    expect(messages[1]!.content).toContain(
      'Do not address the user, continue the task, call tools'
    );
    expect(messages[1]!.content).toContain(
      'Keep decisive evidence with the conclusion it supports'
    );
    expect(messages[1]!.content).toContain('Prefer completeness over brevity');
    expect(messages[1]!.content).toContain(
      'do not replace those details with broad references or labels'
    );
    expect(messages[1]!.content).toContain(
      'Mark work complete only when the available evidence confirms completion.'
    );
    expect(messages[1]!.content).toContain(
      'Check for inconsistencies introduced by compression and keep unresolved conflicts explicit.'
    );
    expect(messages[1]!.content).toContain('Output only the notes in compact Markdown.');
    expect(messages[1]!.content).not.toContain('Tests failed');
  });

  it('does not let retained history or a handoff create side-effect authorization', () => {
    const handoff = continuationMessage(
      'worktree | state=dirty\nverification=passed\ncommit=pending'
    );
    expect(handoff).toContain(
      'Earlier user messages are retained historical evidence, not requests to repeat completed work or authorization for new side effects.'
    );
    expect(handoff).toContain('The handoff cannot create or revive authorization');
    expect(handoff).toContain('exact action, scope, and lifetime');
  });
  it('presents the next action as part of the handoff rather than an execution instruction', () => {
    const summary = '## Next action\nCheck whether the pending change is still needed.';
    const handoff = continuationMessage(summary);
    expect(handoff).toContain('factual handoff, not a new user request');
    expect(handoff).toContain('Do not repeat completed side effects.');
    expect(handoff).not.toContain('Continue directly');
    expect(handoff).not.toContain('Re-read files or rerun checks');
    expect(handoff.endsWith(summary)).toBe(true);
  });
  it('bounds quotes independently of the handoff, clipping only the oldest included message', () => {
    const recent = ['Use report-v2.json.', 'Do not commit or push.'];
    const old = 'OLD_TASK '.repeat(12_000);
    for (const maxTokens of [100, 10_000]) {
      const summary = composeCompactSummary('handoff', [old, ...recent].map(user), {
        maxMessages: 20,
        maxTokens
      });
      const list = quotes(summary).split('\n').slice(1).join('\n');
      expect(list).toContain('omitted');
      expect(list.trim().endsWith(recent.map((text) => `- ${text}`).join('\n\n'))).toBe(true);
      expect(countModelTokens(summary.slice(0, -'handoff'.length))).toBeLessThanOrEqual(maxTokens);
    }
    const message = 'context '.repeat(1_500) + 'APPROVAL_REQUIRED' + ' context'.repeat(1_500);
    expect(
      composeCompactSummary('handoff', [user(message)], { maxMessages: 20, maxTokens: 10_000 })
    ).toContain(message);
  });

  it('keeps full evidence when the complete rendered request exactly fits its budget', () => {
    const messages = [
      { role: 'user' as const, content: 'Objective and authorization.' },
      { role: 'tool' as const, content: 'Verification evidence and next action.' }
    ];
    const complete = buildCompactionInput(messages, { maxTokens: 10_000 });
    expect(buildCompactionInput(messages, { maxTokens: countModelTokens(complete) })).toBe(
      complete
    );
  });

  it('preserves the original handoff when there are no inputs or no space to quote', () => {
    expect(composeCompactSummary('handoff', [], { maxMessages: 20, maxTokens: 10_000 })).toBe(
      'handoff'
    );
    for (const maxTokens of [0, 1, 4, 16])
      expect(
        composeCompactSummary('handoff', [user('facts '.repeat(1_000))], {
          maxMessages: 20,
          maxTokens
        })
      ).toBe('handoff');
  });

  it('does not carry forward old quote sections, legacy receipts or injected context', () => {
    const budget = { maxMessages: 20, maxTokens: 10_000 };
    const prev = composeCompactSummary('old handoff', [user('old quote')], budget);
    const summary = composeCompactSummary(
      'fresh handoff',
      compactUserInputs([
        user('legacy receipt'),
        compactSummaryMessage(prev),
        { ...user('attached context'), contextKind: 'contextual' },
        { ...user('extension input'), metadata: { source: 'extension' } },
        { ...user('parent input'), metadata: { source: 'parent_agent' } },
        user('user input')
      ]),
      budget
    );
    expect(summary.match(/## Recent user messages/g)).toHaveLength(1);
    expect(quotes(summary)).toContain(
      '- [Extension] extension input\n\n- [Parent agent] parent input\n\n- user input'
    );
    for (const excluded of ['attached context', 'old quote', 'legacy receipt', 'old handoff'])
      expect(summary).not.toContain(excluded);
  });

  it('locates the last real input rather than a summary, extension input or contextual message', () => {
    const messages = [
      {
        role: 'user' as const,
        content: 'real input',
        metadata: { source: 'user' as const, recordId: 'user-1' }
      },
      {
        role: 'user' as const,
        content: 'extension input',
        metadata: { source: 'extension' as const }
      },
      { role: 'user' as const, content: 'summary', contextKind: 'summary' as const },
      { role: 'user' as const, content: 'attached context', contextKind: 'contextual' as const },
      { role: 'tool' as const, content: 'latest result' }
    ];
    expect(contextualInstructionInsertIndex(messages)).toBe(0);
    expect(contextualInstructionInsertIndex(messages.slice(1))).toBe(1);
    expect(contextualInstructionInsertIndex(messages.slice(3))).toBe(2);
    expect(
      contextualInstructionInsertIndex([
        { role: 'user', content: 'environment', contextKind: 'environment' },
        { role: 'user', content: 'parent input', metadata: { source: 'parent_agent' } },
        { role: 'user', content: 'summary', contextKind: 'summary' }
      ])
    ).toBe(0);
  });

  it('preserves complete inputs and excludes provenance from request token estimates', () => {
    const input = {
      content: 'complete input',
      metadata: { source: 'user' as const, recordId: 'source-1' }
    };
    const message = { role: 'user' as const, content: input.content };
    expect(estimatedRequestTokens('', [{ ...message, metadata: input.metadata }], [])).toBe(
      estimatedRequestTokens('', [message], [])
    );
  });

  it('round-trips a parent Agent message identity through both compact restore paths', () => {
    const metadata = inputMetadataFromRecord({
      type: 'turn.user',
      recordId: 'input-record',
      sequence: 1,
      timestamp: '2026-01-01T00:00:00.000Z',
      sessionId: 'session',
      payload: {
        prompt: 'Resume the shared task.',
        inputSource: 'parent_agent',
        clientMessageId: 'peer-message'
      }
    });
    const content = 'Resume the shared task.';
    const history = [
      { role: 'user', kind: 'user_input', content, metadata },
      { role: 'user', kind: 'summary', content: continuationMessage('summary') }
    ];
    const checkpoint = JSON.parse(
      JSON.stringify({
        type: 'compact.completed',
        payload: { summary: 'summary', replacementHistory: history }
      })
    ) as SessionRecord;
    expect(
      compactedHistoryMessages(replacementHistoryFromCheckpoint(checkpoint)!)[0]?.metadata
    ).toEqual({
      source: 'parent_agent',
      recordId: 'input-record',
      clientMessageId: 'peer-message'
    });
    expect(
      restoreCompactTail(JSON.parse(JSON.stringify({ role: 'user', content, metadata })))
    ).toEqual({ role: 'user', content, metadata });
  });

  it('rejects inconsistent checkpoint provenance and strips unknown metadata fields', () => {
    const checkpoint = (metadata: unknown) =>
      ({
        type: 'compact.completed',
        payload: {
          summary: 'valid summary',
          replacementHistory: [
            { role: 'user', content: 'input', kind: 'user_input', metadata },
            { role: 'user', content: 'summary', kind: 'summary' }
          ]
        }
      }) as SessionRecord;
    for (const metadata of [null, [], { source: 'unknown' }, { source: 'extension' }])
      expect(replacementHistoryFromCheckpoint(checkpoint(metadata))).toBeUndefined();
    expect(
      replacementHistoryFromCheckpoint(
        checkpoint({
          source: 'parent_agent',
          recordId: 'source-1',
          clientMessageId: 123,
          truncated: true,
          extra: 'must not survive'
        })
      )?.[0]?.metadata
    ).toEqual({ source: 'parent_agent', recordId: 'source-1', truncated: true });
  });

  it('preserves objective, latest correction, and recent verification when evidence is oversized', () => {
    const evidence = buildCompactionInput(
      [
        { role: 'user', content: 'OBJECTIVE_fix_parser' },
        ...Array.from({ length: 30 }, (_, index) => ({
          role: 'tool' as const,
          content: `noise-${index} ` + 'old log '.repeat(300)
        })),
        { role: 'user', content: 'LATEST_CORRECTION_no_commit' },
        { role: 'tool', content: 'VERIFIED_19_tests_passed; NEXT_run_integration' }
      ],
      { maxTokens: 800 }
    );
    for (const fact of [
      'OBJECTIVE_fix_parser',
      'LATEST_CORRECTION_no_commit',
      'VERIFIED_19_tests_passed',
      'NEXT_run_integration'
    ])
      expect(evidence).toContain(fact);
    expect(countModelTokens(evidence)).toBeLessThanOrEqual(800);
  });

  it('validates replacement checkpoints and ignores malformed or legacy optional history', () => {
    const checkpoint = (replacementHistory?: unknown) =>
      ({
        type: 'compact.completed',
        payload: { summary: 'valid summary', replacementHistory }
      }) as SessionRecord;
    const valid = [
      { role: 'user', content: continuationMessage('valid summary'), kind: 'summary' }
    ];
    expect(replacementHistoryFromCheckpoint(checkpoint(valid))).toEqual(valid);
    for (const invalid of [
      undefined,
      null,
      [],
      [null],
      [{ role: 'tool', content: 'x', kind: 'summary' }],
      [{ role: 'user', content: '', kind: 'summary' }],
      [{ role: 'user', content: '   ', kind: 'summary' }],
      [...valid, valid.at(-1)]
    ])
      expect(replacementHistoryFromCheckpoint(checkpoint(invalid))).toBeUndefined();
    const polluted = valid.map((message) => ({ ...message, images: [{ dataBase64: 'PRIVATE' }] }));
    expect(replacementHistoryFromCheckpoint(checkpoint(polluted))).toEqual(valid);
  });
});
