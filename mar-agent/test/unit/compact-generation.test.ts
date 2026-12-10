import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentError } from '../../src/error.js';
import { ExtensionRequestBridge } from '../../src/extensions/model-request.js';
import type { ModelEvent, ModelRequest, ModelTurnSession } from '../../src/model/contracts.js';
import { generateCompactionCandidate } from '../../src/runtime/compaction/generate.js';
import {
  CompactionOperation,
  type CompactionProgress
} from '../../src/runtime/compaction/operation.js';
import { projectSessionRequestMessages } from '../../src/sdk/request-preparation.js';
import { ResourceInputProjection } from '../../src/sdk/resource-input.js';

const snapshot = () => {
  const history: ModelRequest['messages'] = [
    { role: 'user' as const, content: 'Keep the original objective.' },
    { role: 'assistant' as const, content: 'Verified the first step.' }
  ];
  return {
    history,
    nativeRequest: {
      messages: projectSessionRequestMessages(
        history,
        [{ index: 0, kind: 'instructions', content: 'PRIVATE_RUNTIME_CONTEXT' }],
        false,
        false
      )
    },
    system: 'System.',
    tools: [],
    contextWindowTokens: 100_000,
    latestUsage: undefined,
    reasoningEffort: 'medium' as const,
    reason: 'manual' as const,
    promptCacheKey: 'candidate-only'
  };
};
const answer: ModelEvent[] = [
  { type: 'text.completed', itemId: 'summary', text: '  Complete handoff.  ' },
  { type: 'usage', usage: { inputTokens: 25, outputTokens: 5 } },
  { type: 'completed', reason: 'completed' }
];
const operations: CompactionOperation[] = [];
afterEach(async () => {
  await Promise.all(operations.splice(0).map((operation) => operation.dispose()));
  vi.useRealTimers();
});
function dependencies(
  script: (request: ModelRequest, signal: AbortSignal) => AsyncIterable<ModelEvent>,
  signal = new AbortController().signal,
  record: (progress: CompactionProgress) => void | Promise<void> = () => undefined
) {
  const operation = new CompactionOperation(signal, record);
  operations.push(operation);
  const turn: ModelTurnSession = { start: vi.fn(script), close: vi.fn(async () => undefined) };
  return {
    operation,
    turn,
    generateExtension: vi.fn(async (_history: ModelRequest['messages']) => undefined),
    transformRequest: vi.fn(async (request: ModelRequest) => request),
    stream: (start: (signal: AbortSignal) => AsyncIterable<ModelEvent>, signal: AbortSignal) =>
      start(signal),
    observeUsage: vi.fn(async () => undefined),
    onAttemptDiagnostic: vi.fn()
  };
}

describe('compaction candidate generation', () => {
  it('returns only a complete candidate without mutating the snapshot or closing borrowed resources', async () => {
    const input = snapshot();
    const before = structuredClone(input);
    const d = dependencies(async function* () {
      yield* answer;
    });
    await expect(generateCompactionCandidate(input, d)).resolves.toEqual({
      summary: 'Complete handoff.',
      usage: { inputTokens: 25, outputTokens: 5 }
    });
    expect(input).toEqual(before);
    expect(d.turn.close).not.toHaveBeenCalled();
    expect(d.transformRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: expect.arrayContaining(input.history),
        toolChoice: 'none',
        promptCacheKey: 'candidate-only'
      })
    );
    expect(d.observeUsage).toHaveBeenCalledExactlyOnceWith({ inputTokens: 25, outputTokens: 5 });
    expect(d.transformRequest.mock.calls[0]![0].messages).toContainEqual(
      expect.objectContaining({ content: 'PRIVATE_RUNTIME_CONTEXT' })
    );
    expect(d.generateExtension.mock.calls[0]![0]).toEqual(input.history);
  });

  it.each(['context_length_exceeded', 'MAR_AGENT_INLINE_MEDIA_LIMIT'])(
    'retries a native prefix rejected with %s as bounded text',
    async (code) => {
      let requests = 0;
      const input = snapshot();
      const image = { mimeType: 'image/png', resourceId: 'screenshot' };
      const reasoning = {
        role: 'provider' as const,
        contextKind: 'private' as const,
        content: '',
        provider: 'OPENAI_RESPONSES' as const,
        item: { type: 'reasoning', encrypted_content: 'opaque' }
      };
      const visual = { role: 'user' as const, content: 'Visual evidence', images: [image] };
      input.history = [...input.history, visual, reasoning];
      input.nativeRequest.messages = [...input.nativeRequest.messages, visual, reasoning];
      const prepare = vi.fn(async (request: ModelRequest) => ({
        ...request,
        messages: request.messages.map((message) =>
          message.images ? { ...message, images: [{ ...image, dataBase64: 'YQ==' }] } : message
        )
      }));
      const d = dependencies(async function* () {
        if (++requests === 1) throw new AgentError(code, 'Overflow.');
        yield* answer;
      });
      await expect(
        generateCompactionCandidate(
          {
            ...input,
            nativeRequest: { ...input.nativeRequest, prepare }
          },
          d
        )
      ).resolves.toHaveProperty('summary', 'Complete handoff.');
      expect(d.generateExtension).toHaveBeenCalledTimes(1);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(d.transformRequest).toHaveBeenCalledTimes(2);
      const first = d.transformRequest.mock.calls[0]![0];
      const fallback = d.transformRequest.mock.calls[1]![0];
      expect(first.messages).not.toEqual(fallback.messages);
      expect(fallback.messages.map((message) => message.content).join('\n')).toContain(
        'Visual evidence'
      );
      expect(JSON.stringify(fallback.messages)).not.toContain('opaque');
      expect(fallback.retryState).toBe(first.retryState);
      expect(d.turn.start).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          preserveToolChoiceForCache: true,
          messages: expect.arrayContaining([
            expect.objectContaining({ images: [{ ...image, dataBase64: 'YQ==' }] }),
            reasoning
          ])
        }),
        expect.anything()
      );
      expect(d.turn.start).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ preserveToolChoiceForCache: false }),
        expect.anything()
      );
      expect(JSON.stringify(first.messages)).toContain('PRIVATE_RUNTIME_CONTEXT');
      expect(JSON.stringify(fallback.messages)).not.toContain('PRIVATE_RUNTIME_CONTEXT');
      expect(
        fallback.messages.every((message) => !message.images && message.role !== 'provider')
      ).toBe(true);
    }
  );

  it.each([
    { type: 'client_tool.call', callId: 'unexpected', name: 'read', arguments: {} },
    {
      type: 'hosted_tool',
      itemId: 'unexpected',
      kind: 'WEB_SEARCH',
      status: 'RUNNING',
      summary: {}
    }
  ] satisfies ModelEvent[])('rejects $type without generating a second candidate', async (call) => {
    const requests: ModelRequest[] = [];
    const d = dependencies(async function* (request) {
      requests.push(request);
      yield answer[0]!;
      yield call;
    });
    d.transformRequest.mockImplementation(async (request) => ({
      ...request,
      toolChoice: 'auto'
    }));
    await expect(generateCompactionCandidate(snapshot(), d)).rejects.toMatchObject({
      code: 'MAR_AGENT_MODEL_PROTOCOL_ERROR'
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.toolChoice).toBe('none');
    expect(requests[0]!.preserveToolChoiceForCache).toBe(true);
    expect(d.transformRequest).toHaveBeenCalledOnce();
  });

  it('budgets the captured request projection before choosing bounded durable evidence', async () => {
    const input = snapshot();
    input.nativeRequest.messages = projectSessionRequestMessages(
      input.history,
      [{ index: 0, kind: 'instructions', content: 'PRIVATE_LARGE_CONTEXT'.repeat(20_000) }],
      false,
      false
    );
    const d = dependencies(async function* () {
      yield* answer;
    });
    const prepare = vi.fn(async (request: ModelRequest) => request);
    await generateCompactionCandidate(
      {
        ...input,
        nativeRequest: { ...input.nativeRequest, prepare }
      },
      d
    );
    expect(prepare).not.toHaveBeenCalled();
    expect(d.transformRequest).toHaveBeenCalledTimes(1);
    const request = d.transformRequest.mock.calls[0]![0];
    expect(request.messages).toHaveLength(2);
    expect(JSON.stringify(request.messages)).not.toContain('PRIVATE_LARGE_CONTEXT');
    expect(JSON.stringify(request.messages)).toContain('Keep the original objective.');
  });

  it('does not dispatch a visual snapshot invalidated while recording the start', async () => {
    const input = snapshot();
    const row = {
      role: 'user' as const,
      content: 'Image evidence',
      metadata: { source: 'user' as const, recordId: 'attachment' },
      images: [{ mimeType: 'image/png', resourceId: 'image' }]
    };
    const store = {
      readResource: vi.fn(async () => ({ mimeType: 'image/png', dataBase64: 'YQ==' }))
    };
    const visual = new ResourceInputProjection(false, store, 'session', [row]);
    const d = dependencies(
      async function* () {
        yield* answer;
      },
      undefined,
      ({ state }) => {
        if (state === 'STARTED') {
          visual.adoptGc({
            version: 1,
            evictedThrough: { sourceId: 'input:attachment', imageIndex: 0 }
          });
        }
      }
    );
    await expect(
      generateCompactionCandidate(
        { ...input, nativeRequest: visual.captureReplay([...input.nativeRequest.messages, row]) },
        d
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_COMPACT_STALE' });
    expect(store.readResource).toHaveBeenCalledOnce();
    expect(d.turn.start).not.toHaveBeenCalled();
  });

  it('cancels while an uncancellable media read is still pending', async () => {
    const input = snapshot();
    const entered = Promise.withResolvers<void>();
    const read = Promise.withResolvers<ModelRequest>();
    const controller = new AbortController();
    const error = new AgentError('MAR_AGENT_CANCELLED', 'Cancelled.');
    const d = dependencies(async function* () {
      yield* answer;
    }, controller.signal);
    const pending = generateCompactionCandidate(
      {
        ...input,
        nativeRequest: {
          ...input.nativeRequest,
          prepare: async () => {
            entered.resolve();
            return read.promise;
          }
        }
      },
      d
    );
    const cancelled = expect(pending).rejects.toBe(error);
    await entered.promise;
    try {
      controller.abort(error);
      await cancelled;
    } finally {
      read.resolve(d.transformRequest.mock.calls[0]![0]);
    }
    expect(d.turn.start).not.toHaveBeenCalled();
  });

  it.each(['native text-only', 'bounded fallback'] as const)(
    'keeps %s requests text-only after request middleware',
    async (kind) => {
      const input = snapshot();
      const prepare = vi.fn(async (request: ModelRequest) => request);
      const d = dependencies(async function* () {
        yield* answer;
      });
      const media = [{ mimeType: 'image/png', dataBase64: 'YQ==' }];
      d.transformRequest.mockImplementation(async (request) => ({
        ...request,
        images: media,
        messages: request.messages.map((message) => ({ ...message, images: media }))
      }));
      await generateCompactionCandidate(
        kind === 'bounded fallback'
          ? {
              ...input,
              contextWindowTokens: 3_000,
              nativeRequest: {
                messages: [{ role: 'user', content: 'Long context. '.repeat(10_000) }],
                prepare
              }
            }
          : input,
        d
      );
      expect(prepare).not.toHaveBeenCalled();
      const dispatched = vi.mocked(d.turn.start).mock.calls[0]![0];
      expect(dispatched.images).toBeUndefined();
      expect(dispatched.messages.every((message) => message.images === undefined)).toBe(true);
    }
  );

  it('keeps the native Compact control row text-only before resolving image references', async () => {
    const input = snapshot();
    const row = {
      role: 'user' as const,
      content: 'Historical image evidence',
      images: [{ mimeType: 'image/png', resourceId: 'history' }]
    };
    const store = {
      readResource: vi.fn(async (_sessionId: string, _id: string) => ({
        mimeType: 'image/png',
        dataBase64: 'YQ=='
      }))
    };
    const visual = new ResourceInputProjection(false, store, 'session', [row]);
    const d = dependencies(async function* () {
      yield* answer;
    });
    d.transformRequest.mockImplementation(async (request) => {
      const bridge = new ExtensionRequestBridge('model', request);
      const control = bridge.view.messages.at(-1)!;
      if (control.role !== 'user') throw new Error('Expected the Compact control row');
      return bridge.lower({
        ...bridge.view,
        messages: [
          ...bridge.view.messages.slice(0, -1),
          {
            ...control,
            content: `${control.content}\nPreserve the historical conclusion.`,
            images: [{ mimeType: 'image/png', resourceId: 'injected-control-image' }]
          }
        ]
      });
    });
    await generateCompactionCandidate(
      { ...input, nativeRequest: visual.captureReplay([...input.nativeRequest.messages, row]) },
      d
    );
    const dispatched = vi.mocked(d.turn.start).mock.calls[0]![0];
    expect(dispatched.messages.at(-2)?.images).toEqual([
      { mimeType: 'image/png', resourceId: 'history', dataBase64: 'YQ==' }
    ]);
    expect(dispatched.messages.at(-1)).toMatchObject({
      contextKind: 'compact_control',
      content: expect.stringContaining('Preserve the historical conclusion.')
    });
    expect(dispatched.messages.at(-1)?.images).toBeUndefined();
    expect(store.readResource.mock.calls).toEqual([['session', 'history']]);
  });

  it.each(['max_output', 'cancelled'] as const)(
    'rejects a partial %s result rather than returning a candidate',
    async (reason) => {
      const d = dependencies(async function* () {
        yield answer[0]!;
        yield { type: 'completed', reason };
      });
      await expect(generateCompactionCandidate(snapshot(), d)).rejects.toMatchObject({
        code: 'MAR_AGENT_COMPACT_FAILED'
      });
      expect(d.turn.close).not.toHaveBeenCalled();
    }
  );
});
