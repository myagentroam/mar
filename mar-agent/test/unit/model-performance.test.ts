import { activeSessionDirectory } from '../support/jsonl-session-path.js';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { LocalAgentHost } from '../../src/host.js';
import { SecretValue, type AgentModelConfiguration } from '../../src/index.js';
import { createAgentWithAdapter } from '../../src/sdk/agent.js';
import type { ModelAdapter, ModelEvent, ModelStreamActivity } from '../../src/model/contracts.js';
import { RecoverableModelError } from '../../src/model/errors/common.js';
import { restoreMessages } from '../../src/runtime/context/restore.js';
import type { SessionRecord } from '../../src/session/store/contracts.js';
import {
  observeModelStreamEvent,
  modelStreamEventObservedAt,
  parseSse
} from '../../src/model/sse.js';
import { AnthropicMessagesAdapter } from '../../src/model/anthropic-messages.js';
import { OpenAiResponsesAdapter } from '../../src/model/openai-responses.js';
import { startResponsesWebSocketServer } from './support/responses-transport-servers.js';

const model: AgentModelConfiguration = {
  id: 'performance',
  name: 'Performance',
  protocol: 'ANTHROPIC_MESSAGES',
  baseUrl: 'https://example.test',
  apiKey: new SecretValue('test-only'),
  modelId: 'performance',
  contextWindowTokens: 200_000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: [],
  defaultReasoningEffort: 'medium',
  titleGeneration: false,
  codeMode: false,
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
};

type ScheduledEvent = readonly [number, ModelEvent, number?];

async function measure(
  schedule: readonly ScheduledEvent[],
  options: {
    readonly cancelAfterUsage?: boolean;
    readonly interruptedAttempt?: {
      readonly events: readonly ScheduledEvent[];
      readonly at: number;
    };
  } = {}
) {
  const home = await mkdtemp(join(tmpdir(), 'mar-model-performance-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace);
  let now = 0;
  let starts = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const adapter: ModelAdapter = {
    configuration: model,
    async *start({ retryState }): AsyncIterable<ModelEvent> {
      const interruption = starts++ === 0 ? options.interruptedAttempt : undefined;
      for (const [at, event, observedAt] of interruption?.events ?? schedule) {
        now = at;
        yield observeModelStreamEvent(structuredClone(event), observedAt);
      }
      if (interruption && retryState) {
        now = interruption.at;
        retryState.retryDelayMs = 0;
        throw new RecoverableModelError('MAR_AGENT_MODEL_PROTOCOL_ERROR', 'Interrupted stream.');
      }
    }
  };
  const agent = await createAgentWithAdapter(
    {
      mode: 'normal',
      models: [model],
      host: new LocalAgentHost({ homeDirectory: home, workspace })
    },
    () => adapter
  );
  try {
    const session = await agent.createSession({ workspace, title: 'Performance' });
    const execution = session.run({ prompt: 'Measure without estimating tokens.' });
    const events = [];
    let cancellationTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      for await (const event of execution) {
        events.push(event);
        if (
          options.cancelAfterUsage &&
          cancellationTimer === undefined &&
          event.type === 'usage.updated'
        )
          cancellationTimer = setTimeout(() => execution.cancel(), 0);
      }
      const result = await execution.result();
      if (options.cancelAfterUsage) expect(result.status).toBe('cancelled');
    } finally {
      if (cancellationTimer !== undefined) clearTimeout(cancellationTimer);
    }
    const persisted = await readFile(
      join(await activeSessionDirectory(home, session.id), 'events-000001.jsonl'),
      'utf8'
    );
    return {
      events,
      persisted,
      metrics: events.filter((event) => event.type === 'model.performance')
    };
  } finally {
    await agent.dispose();
    clock.mockRestore();
    await rm(home, { recursive: true, force: true });
  }
}

const delta = (text: string): ModelEvent => ({
  type: 'text.delta',
  itemId: 'answer',
  phase: 'final_answer',
  delta: text
});
const answer: ModelEvent = { type: 'text.completed', itemId: 'answer', text: 'Done.' };
const usage = (outputTokens: number): ModelEvent => ({ type: 'usage', usage: { outputTokens } });
const complete: ModelEvent = { type: 'completed', reason: 'completed' };

describe('Streaming direct exec', () => {
  it('locates unresolved admissions within their execution without copying tool input', async () => {
    const record = (
      sequence: number,
      executionId: string,
      type: string,
      payload: unknown
    ): SessionRecord => ({
      sequence,
      recordId: `record-${sequence}`,
      sessionId: 'fixture-session',
      executionId,
      timestamp: '2026-12-01T00:00:00.000Z',
      type,
      payload
    });
    const callId = 'call'.repeat(40);
    const records = [
      record(1, 'first', 'tool.started', {
        callId,
        toolName: 'run_command',
        input: { command: 'private command' }
      }),
      record(2, 'first', 'tool.started', { callId, toolName: 'run_command', parentCallId: 'cell' }),
      record(3, 'first', 'tool.early_admitted', { callId }),
      record(4, 'second', 'tool.early_admitted', { callId }),
      record(5, 'second', 'tool.started', { callId, toolName: 'run_command' })
    ];
    const { messages } = await restoreMessages(
      { readResource: async () => undefined, readInputImages: async () => [] },
      'fixture-session',
      records,
      { includeImages: false }
    );
    expect(messages).toHaveLength(2);
    const boundedId = `${callId.slice(0, 128)}…`;
    expect(messages[0]?.content).toContain(
      `call ID "${boundedId}"; tool.started session record #1`
    );
    expect(messages[1]?.content).toContain(
      `call ID "${boundedId}"; tool.early_admitted session record #4) may have run`
    );
    expect(messages.map(({ content }) => content).join('\n')).not.toContain('private command');
  });

  it.each(['approval', 'interceptor', 'scoped-interceptor', 'opt-out'] as const)(
    'defers exec to the batch boundary for %s',
    async (reason) => {
      vi.stubEnv('MAR_AGENT_EARLY_EXEC', reason === 'opt-out' ? '0' : '1');
      const home = await mkdtemp(join(tmpdir(), 'mar-deferred-exec-'));
      const workspace = join(home, 'workspace');
      await mkdir(workspace);
      let streamExited = false;
      const approval = vi.fn(async () => {
        expect(streamExited).toBe(true);
        return 'APPROVED' as const;
      });
      const intercept = vi.fn(() => expect(streamExited).toBe(true));
      const hasInterceptor = reason === 'interceptor' || reason === 'scoped-interceptor';
      const host = new LocalAgentHost({ homeDirectory: home, workspace, approval });
      const invoke = vi.spyOn(host, 'executeTool').mockImplementation(async () => {
        expect(streamExited).toBe(true);
        return { content: 'DEFERRED-RESULT' };
      });
      let rounds = 0;
      const adapter: ModelAdapter = {
        configuration: model,
        async *start() {
          if (rounds++ === 0) {
            yield {
              type: 'client_tool.call',
              callId: 'deferred-exec',
              name: 'run_command',
              arguments: {
                command: 'echo DEFERRED-RESULT',
                ...(reason === 'approval'
                  ? { permission: { action: 'ask', reason: 'Fixture approval.' } }
                  : {})
              }
            };
            yield { type: 'completed', reason: 'tool_use' };
            streamExited = true;
          } else {
            yield answer;
            yield complete;
          }
        }
      };
      const agent = await createAgentWithAdapter(
        {
          mode: 'normal',
          models: [model],
          host,
          ...(hasInterceptor
            ? {
                extensions: [
                  {
                    id: 'defer-exec-fixture',
                    apiVersion: '1.0' as const,
                    attachSession(session) {
                      session.hooks.intercept(
                        'tool.invoke',
                        (tool, _context, next) => {
                          intercept();
                          return next(tool);
                        },
                        reason === 'scoped-interceptor' ? { toolNames: ['run_command'] } : undefined
                      );
                    }
                  }
                ]
              }
            : {})
        },
        () => adapter
      );
      try {
        const session = await agent.createSession({ workspace });
        const execution = session.run({
          prompt: 'Fixture',
          permissionMode: reason === 'approval' ? 'auto' : 'full-access'
        });
        const events = [];
        for await (const event of execution) events.push(event.type);
        expect((await execution.result()).status).toBe('completed');
        expect(events).toContain('tool.completed');
        expect(invoke).toHaveBeenCalledOnce();
        expect(approval).toHaveBeenCalledTimes(reason === 'approval' ? 1 : 0);
        expect(intercept).toHaveBeenCalledTimes(hasInterceptor ? 1 : 0);
        const directory = await activeSessionDirectory(home, session.id);
        expect(await readFile(join(directory, 'events-000001.jsonl'), 'utf8')).not.toContain(
          'tool.early_admitted'
        );
      } finally {
        await agent.dispose();
        await rm(home, { recursive: true, force: true });
        vi.unstubAllEnvs();
      }
    }
  );

  it.each(['normal', 'recovered', 'truncated', 'failed', 'cancelled'] as const)(
    'dispatches a complete exec once before the model leaves (%s)',
    async (ending) => {
      vi.stubEnv('MAR_AGENT_EARLY_EXEC', '1');
      const home = await mkdtemp(join(tmpdir(), 'mar-early-exec-'));
      const workspace = join(home, 'workspace');
      await mkdir(workspace);
      const host = new LocalAgentHost({ homeDirectory: home, workspace });
      const execute = host.executeTool.bind(host);
      const actual = vi.spyOn(host, 'executeTool').mockImplementation(async (call, context) => {
        const directory = await activeSessionDirectory(home, context.sessionId!);
        expect(await readFile(join(directory, 'events-000001.jsonl'), 'utf8')).toContain(
          'tool.early_admitted'
        );
        return ending === 'normal' ? await execute(call, context) : { content: 'EARLY-RESULT' };
      });
      let cancel = () => {};
      let starts = 0;
      const call = {
        type: 'client_tool.call',
        callId: 'early-exec',
        name: 'run_command',
        arguments: { command: 'echo EARLY-RESULT', login: false }
      } as const;
      const adapter: ModelAdapter = {
        configuration: model,
        async *start(request) {
          if (starts++ === 0) {
            yield call;
            await vi.waitFor(() => expect(actual).toHaveBeenCalledOnce());
            yield { ...call };
            if (ending === 'failed') throw new Error('Fixture protocol failure');
            if (ending === 'recovered') {
              request.retryState!.retryDelayMs = 0;
              throw new RecoverableModelError(
                'MAR_AGENT_MODEL_PROTOCOL_ERROR',
                'Fixture stream disconnected.'
              );
            }
            if (ending === 'cancelled') cancel();
            if (ending === 'truncated') {
              yield { ...call, callId: 'incomplete', argumentError: 'Truncated fixture' };
              yield { type: 'completed', reason: 'max_output' };
            } else yield { type: 'completed', reason: 'tool_use' };
          } else {
            expect(request.messages.filter((message) => message.role === 'tool')).toEqual([
              expect.objectContaining({
                callId: call.callId,
                content: expect.stringContaining('EARLY-RESULT'),
                isError: false
              })
            ]);
            yield answer;
            yield complete;
          }
        }
      };
      const agent = await createAgentWithAdapter(
        { mode: 'normal', models: [model], host },
        () => adapter
      );
      try {
        const session = await agent.createSession({ workspace });
        const execution = session.run({ prompt: 'Fixture', permissionMode: 'full-access' });
        cancel = () => execution.cancel();
        const events = [];
        for await (const event of execution) events.push(event.type);
        const completes = ending === 'normal' || ending === 'recovered';
        expect((await execution.result()).status).toBe(
          completes ? 'completed' : ending === 'cancelled' ? 'cancelled' : 'failed'
        );
        expect(starts).toBe(completes ? 2 : 1);
        expect(actual).toHaveBeenCalledOnce();
        const directory = await activeSessionDirectory(home, session.id);
        const records: SessionRecord[] = (
          await readFile(join(directory, 'events-000001.jsonl'), 'utf8')
        )
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        const modelResults = records.filter(
          (record) =>
            record.type === 'model.context' && (record.payload as { role?: string }).role === 'tool'
        );
        expect(modelResults).toEqual([
          expect.objectContaining({ payload: expect.objectContaining({ callId: call.callId }) })
        ]);
        expect(
          events.filter((type) => type === 'tool.completed' || type === 'tool.failed')
        ).toHaveLength(1);
        if (ending === 'failed') {
          const store = {
            readResource: async () => {
              throw new Error('Unexpected resource read');
            },
            readInputImages: async () => []
          };
          const restored = await restoreMessages(store, session.id, records, {
            includeImages: false
          });
          expect(
            restored.messages.some((message) => message.content.includes('may have run'))
          ).toBe(false);
          const afterCrash = await restoreMessages(
            store,
            session.id,
            records.slice(
              0,
              records.findIndex((record) => record.type === 'tool.early_admitted') + 1
            ),
            { includeImages: false }
          );
          const started = records.find((record) => record.type === 'tool.started')!;
          expect(afterCrash.messages).toContainEqual(
            expect.objectContaining({
              role: 'user',
              contextKind: 'contextual',
              content: expect.stringContaining(
                `(call ID "${call.callId}"; tool.started session record #${started.sequence}) may have run`
              )
            })
          );
          expect(afterCrash.messages.map((message) => message.content).join('\n')).not.toContain(
            call.arguments.command
          );
          expect(
            afterCrash.messages.some(
              (message) => message.role === 'tool_call' || message.role === 'tool'
            )
          ).toBe(false);
        }
      } finally {
        await agent.dispose();
        await rm(home, { recursive: true, force: true });
        vi.unstubAllEnvs();
      }
    }
  );
});

describe('Model output performance', () => {
  it.each([
    {
      scenario: 'the gateway corrects input at the end',
      finalInput: { input_tokens: 3_141, cache_read_input_tokens: 120_832 },
      expected: { inputTokens: 3_141, contextInputTokens: 123_973, cacheReadTokens: 120_832 }
    },
    {
      scenario: 'Anthropic reports input only at the start',
      finalInput: {},
      expected: { inputTokens: 36_753, contextInputTokens: 36_753 }
    }
  ])('updates context once from merged usage when $scenario', async ({ finalInput, expected }) => {
    const events = await nativeEvents('ANTHROPIC_MESSAGES', [
      { type: 'message_start', message: { id: 'reply', usage: { input_tokens: 36_753 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done.' } },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { ...finalInput, output_tokens: 20 }
      },
      { type: 'message_stop' }
    ]);
    const result = await measure(events.map((event, index) => [100 + index, event]));
    const expectedUsage = expect.objectContaining({ ...expected, outputTokens: 20 });
    expect(result.events.filter((event) => event.type === 'usage.updated')).toEqual([
      expectedUsage
    ]);
    const records = result.persisted
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as SessionRecord);
    expect(records.filter((record) => record.type === 'usage.updated')).toEqual([
      expect.objectContaining({ payload: expectedUsage })
    ]);
    expect(result.metrics.at(-1)).toMatchObject({ outputTokens: 20, tokensPerSecond: 20 });
  });

  it('does not publish or persist intermediate context usage for a cancelled request', async () => {
    const result = await measure([
      [100, { type: 'usage', final: false, usage: { inputTokens: 36_753 } }],
      [200, delta('A')],
      [1_200, { type: 'completed', reason: 'cancelled' }]
    ]);
    expect(result.events.some((event) => event.type === 'usage.updated')).toBe(false);
    expect(result.persisted).not.toContain('"type":"usage.updated"');
    expect(result.metrics).toHaveLength(1);
    expect(result.metrics[0]).not.toHaveProperty('tokensPerSecond');
  });

  it.each([
    [0, undefined],
    [0.5, 302],
    [400, 302],
    [999.5, 302],
    [1_000, 302],
    [1_000.49, 301.85],
    [1_400, 215.71]
  ])('estimates end-to-end TPS for a %s ms request', async (duration, expectedTps) => {
    const result = await measure([
      [900, delta('A'), 0],
      [20_000, { type: 'output.completed' }, duration],
      [20_000, { type: 'usage', final: true, usage: { outputTokens: 302 } }, duration],
      [20_000, answer],
      [20_000, complete, duration]
    ]);
    expect(result.metrics[0]).toMatchObject({ latencyMs: 0 });
    expect(result.events).toContainEqual(
      expect.objectContaining({ type: 'usage.updated', outputTokens: 302 })
    );
    if (expectedTps === undefined) expect(result.metrics).toHaveLength(1);
    else
      expect(result.metrics.at(-1)).toMatchObject({
        outputTokens: 302,
        outputDurationMs: Math.round(duration),
        tokensPerSecond: expectedTps
      });
  });

  it.each([499, 500, 501])(
    'reports two %s ms generation segments independently of end-to-end TPS',
    async (segmentMs) => {
      const result = await measure([
        [100, { type: 'output.started' }],
        [100, delta('A')],
        [100 + segmentMs, { type: 'output.paused' }],
        [10_000, { type: 'output.started' }],
        [10_000, delta('B')],
        [10_000 + segmentMs, { type: 'output.completed' }],
        [20_000, { type: 'usage', final: true, usage: { outputTokens: 100 } }],
        [20_000, answer],
        [20_000, complete]
      ]);
      expect(result.metrics.at(-1)).toMatchObject({
        outputDurationMs: segmentMs * 2,
        tokensPerSecond: 5
      });
    }
  );

  it('estimates TPS without a Latency response', async () => {
    const result = await measure(
      [
        [100, { type: 'output.started' }],
        [800, { type: 'output.completed' }],
        [1_500, { type: 'usage', final: true, usage: { outputTokens: 100 } }],
        [3_000, complete]
      ],
      { cancelAfterUsage: true }
    );
    expect(result.metrics).toHaveLength(1);
    expect(result.metrics[0]).toMatchObject({
      outputTokens: 100,
      outputDurationMs: 700,
      tokensPerSecond: 33.33
    });
    expect(result.metrics[0]).not.toHaveProperty('latencyMs');
    expect(result.persisted).not.toContain('model.performance');
  });

  it('starts generation diagnostics on private deltas, not a late public summary', async () => {
    const result = await measure([
      [100, { type: 'output.delta' }],
      [2_000, { type: 'output.delta' }],
      [
        3_900,
        {
          type: 'reasoning.completed',
          representation: 'summary',
          itemId: 'thinking',
          text: 'Public summary.'
        }
      ],
      [4_000, answer],
      [4_000, usage(1_000)],
      [4_000, complete]
    ]);
    expect(result.metrics).toEqual([
      expect.objectContaining({ latencyMs: 100 }),
      expect.objectContaining({
        latencyMs: 100,
        outputTokens: 1_000,
        outputDurationMs: 3_900,
        tokensPerSecond: 250
      })
    ]);
    expect(result.events.some((event) => (event.type as string) === 'output.delta')).toBe(false);
    expect(result.persisted).not.toContain('output.delta');
    expect(result.persisted).not.toContain('model.performance');
  });

  it.each([
    ['completed-only', 250],
    ['same-instant', 250.63],
    ['sub-millisecond', 250.6]
  ] as const)(
    'estimates TPS from request timing without reporting a positive generation millisecond for %s output',
    async (kind, expectedTps) => {
      const schedule: (readonly [number, ModelEvent])[] = [];
      if (kind !== 'completed-only') schedule.push([3_990, delta('A')]);
      if (kind === 'same-instant') schedule.push([3_990, delta('B')]);
      if (kind === 'sub-millisecond') schedule.push([3_990.4, delta('B')]);
      const end = kind === 'same-instant' ? 3_990 : kind === 'sub-millisecond' ? 3_990.4 : 4_000;
      schedule.push([end, answer], [end, usage(1_000)], [end, complete]);
      const result = await measure(schedule);
      expect(result.metrics).toHaveLength(2);
      expect(result.metrics[1]).toMatchObject({
        outputTokens: 1_000,
        tokensPerSecond: expectedTps
      });
      expect(result.metrics[1]).not.toHaveProperty('outputDurationMs');
    }
  );

  it('includes hidden generation before the first public reasoning summary', async () => {
    const result = await measure(
      [
        [100, { type: 'output.started' }],
        [
          29_900,
          {
            type: 'reasoning.completed',
            representation: 'summary',
            itemId: 'thinking',
            text: 'Summary.'
          }
        ],
        [30_000, delta('A')],
        [30_050, delta('B')],
        [30_100, usage(5_100)],
        [30_100, complete]
      ],
      { cancelAfterUsage: true }
    );
    expect(result.metrics.at(-1)).toMatchObject({
      latencyMs: 29_900,
      outputTokens: 5_100,
      outputDurationMs: 30_000,
      tokensPerSecond: 169.44
    });
    expect(result.persisted).not.toContain('output.started');
    expect(result.events.some((event) => (event.type as string) === 'output.started')).toBe(false);
  });

  it('uses the native generation end for diagnostics and request completion for TPS', async () => {
    const result = await measure([
      [100, delta('A')],
      [2_000, { type: 'output.completed' }, 1_100],
      [2_000, usage(100)],
      [5_000, answer],
      [5_000, complete]
    ]);
    expect(result.metrics.at(-1)).toMatchObject({
      outputDurationMs: 1_000,
      tokensPerSecond: 20
    });
    expect(result.persisted).not.toContain('output.completed');
  });

  it('includes hosted execution in TPS but not in observed generation time', async () => {
    const result = await measure([
      [100, { type: 'output.started' }],
      [200, delta('A')],
      [700, { type: 'output.paused' }],
      [
        700,
        { type: 'hosted_tool', itemId: 'web', kind: 'WEB_SEARCH', status: 'RUNNING', summary: {} }
      ],
      [
        10_000,
        { type: 'hosted_tool', itemId: 'web', kind: 'WEB_SEARCH', status: 'COMPLETED', summary: {} }
      ],
      [10_100, { type: 'output.started' }],
      [10_200, delta('B')],
      [10_700, { type: 'output.completed' }],
      [15_000, usage(120)],
      [20_000, answer],
      [20_000, complete]
    ]);
    expect(result.metrics.at(-1)).toMatchObject({ outputDurationMs: 1_200, tokensPerSecond: 6 });
  });

  it('resets generation boundaries as well as tokens before a successful retry', async () => {
    const result = await measure([
      [100, { type: 'output.started' }],
      [200, { type: 'output.completed' }],
      [200, usage(1_000)],
      [900, { type: 'output.reset' }],
      [1_000, { type: 'output.started' }],
      [1_500, delta('A')],
      [2_000, { type: 'output.completed' }],
      [2_100, usage(100)],
      [2_500, answer],
      [3_000, complete]
    ]);
    expect(result.metrics.at(-1)).toMatchObject({
      outputDurationMs: 1_000,
      tokensPerSecond: 33.33
    });
  });

  it('does not start generation diagnostics on provider context or hosted execution status', async () => {
    const result = await measure([
      [50, { type: 'response.item', provider: 'OPENAI_RESPONSES', item: { type: 'reasoning' } }],
      [
        100,
        { type: 'hosted_tool', itemId: 'web', kind: 'WEB_SEARCH', status: 'RUNNING', summary: {} }
      ],
      [1_000, delta('A')],
      [2_000, delta('B')],
      [3_000, answer],
      [3_000, usage(100)],
      [3_000, complete]
    ]);
    expect(result.metrics.at(-1)).toMatchObject({
      latencyMs: 50,
      outputDurationMs: 2_000,
      tokensPerSecond: 33.33
    });
  });

  it('uses the latest authoritative tokens and unrounded monotonic duration', async () => {
    const result = await measure([
      [100.2, delta('A')],
      [200, usage(10)],
      [300, delta('B')],
      [1_199.7, answer],
      [1_199.7, usage(100)],
      [1_199.7, complete]
    ]);
    expect(result.metrics.at(-1)).toMatchObject({
      outputTokens: 100,
      outputDurationMs: 1_100,
      tokensPerSecond: 83.35
    });
  });

  it('preserves zero tokens without estimating missing usage from deltas', async () => {
    for (const tokens of [0, undefined]) {
      const schedule: (readonly [number, ModelEvent])[] = [
        [100, delta('A')],
        [900, delta('B')],
        [1_100, answer]
      ];
      if (tokens !== undefined) schedule.push([1_100, usage(tokens)]);
      schedule.push([1_100, complete]);
      const result = await measure(schedule);
      if (tokens === 0) expect(result.metrics.at(-1)).toMatchObject({ tokensPerSecond: 0 });
      else expect(result.metrics).toHaveLength(1);
    }
  });

  it('does not substitute an intermediate usage snapshot for missing final output tokens', async () => {
    const result = await measure([
      [100, delta('A')],
      [200, { type: 'usage', usage: { outputTokens: 100 }, final: false }],
      [1_100, { type: 'output.completed' }],
      [1_100, { type: 'usage', usage: {}, final: true }],
      [2_000, answer],
      [2_000, complete]
    ]);
    expect(result.metrics).toHaveLength(1);
  });

  it.each(['cancelled', 'missing'] as const)(
    'does not settle %s model completion',
    async (terminal) => {
      const schedule: (readonly [number, ModelEvent])[] = [
        [100, delta('A')],
        [1_100, answer],
        [1_100, usage(100)]
      ];
      if (terminal === 'cancelled')
        schedule.push([1_100, { type: 'completed', reason: 'cancelled' }]);
      const result = await measure(schedule);
      expect(result.metrics).toHaveLength(1);
    }
  );

  it('estimates TPS when encrypted reasoning and text arrive in one late Responses batch', async () => {
    const events = await nativeEvents('OPENAI_RESPONSES', [
      { type: 'response.created', response: { id: 'reply' } },
      {
        type: 'response.output_item.done',
        item: { type: 'reasoning', id: 'thinking', encrypted_content: 'opaque', summary: [] }
      },
      { type: 'response.output_text.delta', item_id: 'answer', delta: 'Done.' },
      {
        type: 'response.output_item.done',
        item: {
          type: 'message',
          id: 'answer',
          role: 'assistant',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: 'Done.' }]
        }
      },
      {
        type: 'response.completed',
        response: {
          id: 'reply',
          usage: { output_tokens: 900, output_tokens_details: { reasoning_tokens: 850 } }
        }
      }
    ]);
    const result = await measure(events.map((event, i) => [9_000 + i * 1_000, event, 9_000]));
    expect(result.metrics).toHaveLength(2);
    expect(result.metrics[1]).toMatchObject({
      latencyMs: 9_000,
      outputTokens: 900,
      tokensPerSecond: 100
    });
    expect(result.metrics[1]).not.toHaveProperty('outputDurationMs');
  });

  it('uses transport completion time instead of consumer-side processing delay', async () => {
    const result = await measure([
      [900, delta('A'), 100],
      [3_990, delta('B'), 2_000],
      [5_000, answer],
      [5_000, usage(1_000)],
      [5_000, complete, 4_000]
    ]);
    expect(result.metrics.at(-1)).toMatchObject({
      latencyMs: 100,
      outputDurationMs: 3_900,
      tokensPerSecond: 250
    });
  });

  it('discards failed-attempt generation samples while preserving logical request latency', async () => {
    const result = await measure([
      [100, { type: 'output.delta' }],
      [200, { type: 'output.delta' }],
      [200, usage(1_000)],
      [900, { type: 'output.reset' }],
      [1_000, { type: 'output.delta' }],
      [1_900, { type: 'output.delta' }],
      [2_000, answer],
      [2_000, usage(100)],
      [2_000, complete]
    ]);
    expect(result.metrics.at(-1)).toMatchObject({
      latencyMs: 100,
      outputTokens: 100,
      outputDurationMs: 1_000,
      tokensPerSecond: 50
    });
    expect(result.persisted).not.toContain('output.reset');
    expect(result.events.some((event) => (event.type as string) === 'output.reset')).toBe(false);
  });

  it('includes an interrupted stream that the Runtime retries in the TPS denominator', async () => {
    const result = await measure(
      [
        [7_100, delta('B')],
        [8_000, answer],
        [8_000, usage(160)],
        [8_000, complete]
      ],
      {
        interruptedAttempt: {
          events: [
            [100, delta('A')],
            [4_000, usage(600)]
          ],
          at: 7_000
        }
      }
    );
    expect(result.metrics).toHaveLength(3);
    for (const event of result.metrics.slice(0, 2)) {
      expect(event).toMatchObject({ latencyMs: 100 });
      expect(event).not.toHaveProperty('tokensPerSecond');
    }
    expect(result.metrics[2]).toMatchObject({
      latencyMs: 100,
      outputTokens: 160,
      outputDurationMs: 900,
      tokensPerSecond: 20
    });
  });

  it('starts new TPS timing after recovering a complete client tool call', async () => {
    const result = await measure(
      [
        [7_100, delta('B')],
        [8_000, answer],
        [8_000, usage(160)],
        [8_000, complete]
      ],
      {
        interruptedAttempt: {
          events: [
            [
              100,
              {
                type: 'client_tool.call',
                callId: 'recovered-tool',
                name: 'apply_patch',
                arguments: '*** Begin Patch\n*** Add File: fixture.txt\n+ok\n*** End Patch'
              }
            ]
          ],
          at: 7_000
        }
      }
    );
    expect(result.events).toContainEqual(
      expect.objectContaining({ type: 'tool.completed', callId: 'recovered-tool' })
    );
    expect(result.metrics.at(-1)).toMatchObject({ outputTokens: 160, tokensPerSecond: 160 });
  });
});

async function nativeEvents(
  protocol: AgentModelConfiguration['protocol'],
  source: readonly unknown[],
  activity: ModelStreamActivity[] = []
) {
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(source.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const configuration = { ...model, protocol, baseUrl: `http://127.0.0.1:${address.port}` };
    const adapter: ModelAdapter =
      protocol === 'ANTHROPIC_MESSAGES'
        ? new AnthropicMessagesAdapter(configuration)
        : new OpenAiResponsesAdapter(configuration);
    const events: ModelEvent[] = [];
    for await (const event of adapter.start(
      {
        system: 'Timing fixture',
        messages: [],
        tools: ['read', 'run_command'].map((name) => ({
          name,
          description: name,
          inputSchema: { type: 'object', properties: {} }
        })),
        onStreamActivity: (kind) => {
          activity.push(kind);
        }
      },
      new AbortController().signal
    ))
      events.push(event);
    await adapter.close?.();
    return events;
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
}

describe('Native generation timing normalization', () => {
  it('keeps WebSocket receipt timing while the SDK consumer is delayed', async () => {
    const server = await startResponsesWebSocketServer([
      { type: 'response.created', response: { id: 'reply' } },
      { type: 'response.output_text.delta', item_id: 'answer', delta: 'A' },
      { type: 'response.output_text.delta', item_id: 'answer', delta: 'B' },
      {
        type: 'response.completed',
        response: { id: 'reply', output: [], usage: { output_tokens: 10 } }
      }
    ]);
    let now = 100;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const adapter = new OpenAiResponsesAdapter({
      ...model,
      protocol: 'OPENAI_RESPONSES',
      baseUrl: server.baseUrl,
      responsesTransport: { transport: 'WEBSOCKET' }
    });
    try {
      const deltas: ModelEvent[] = [];
      for await (const event of adapter.start(
        { system: 'Timing fixture', messages: [], tools: [] },
        new AbortController().signal
      )) {
        if (event.type === 'text.delta') {
          deltas.push(event);
          now = 4_000;
        }
      }
      expect(deltas).toHaveLength(2);
      expect(deltas.map((event) => modelStreamEventObservedAt(event))).toEqual([100, 100]);
    } finally {
      await adapter.close();
      await server.server.close();
      clock.mockRestore();
    }
  });

  it('gives all frames in one SSE chunk the same trusted observation time', async () => {
    let now = 100;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const response = new Response(
      'data: {"type":"first","observedAt":999999}\n\ndata: {"type":"second"}\n\n'
    );
    const stream = parseSse(response, new AbortController().signal)[Symbol.asyncIterator]();
    try {
      const first = (await stream.next()).value;
      now = 4_000;
      const second = (await stream.next()).value;
      expect(modelStreamEventObservedAt(first)).toBe(100);
      expect(modelStreamEventObservedAt(second)).toBe(100);
      expect(first).toEqual({ type: 'first', observedAt: 999999 });
      expect(second).toEqual({ type: 'second' });
      await stream.next();
    } finally {
      await stream.return?.();
      clock.mockRestore();
    }
  });

  it('receives later SSE chunks while the SDK consumer is processing an earlier event', async () => {
    let now = 100;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
      }
    });
    const encoder = new TextEncoder();
    source.enqueue(encoder.encode('data: {"type":"first"}\n\n'));
    const stream = parseSse(new Response(body), new AbortController().signal)[
      Symbol.asyncIterator
    ]();
    try {
      expect(modelStreamEventObservedAt((await stream.next()).value)).toBe(100);
      now = 200;
      source.enqueue(encoder.encode('data: {"type":"second"}\n\n'));
      await new Promise<void>((resolve) => setImmediate(resolve));
      source.close();
      now = 4_000;
      expect(modelStreamEventObservedAt((await stream.next()).value)).toBe(200);
      await stream.next();
    } finally {
      await stream.return?.();
      clock.mockRestore();
    }
  });

  it('cancels an eager SSE receiver when the consumer returns early', async () => {
    let cancelled = false;
    const encoder = new TextEncoder();
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"type":"first"}\n\n'));
        },
        cancel() {
          cancelled = true;
        }
      })
    );
    const stream = parseSse(response, new AbortController().signal)[Symbol.asyncIterator]();
    await stream.next();
    await stream.return?.();
    expect(cancelled).toBe(true);
  });

  it('bounds queued SSE bytes and cancels the receiver before delayed consumption resumes', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
      },
      cancel() {
        cancelled = true;
      }
    });
    source.enqueue(new TextEncoder().encode('data: {"type":"first"}\n\n'));
    const stream = parseSse(new Response(body), new AbortController().signal, 64)[
      Symbol.asyncIterator
    ]();
    await stream.next();
    source.enqueue(new Uint8Array(65));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(cancelled).toBe(true);
    await expect(stream.next()).rejects.toThrow(/size limit/);
  });

  it('observes Anthropic thinking and tool JSON, but not empty or signature deltas', async () => {
    const source = [
      {
        type: 'message_start',
        message: { id: 'reply', usage: { input_tokens: 10, output_tokens: 0 } }
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'Private reasoning.' }
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'signature_delta', signature: 'private-signature' }
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'tool', name: 'read', input: {} }
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '' }
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"reads":[]}' }
      },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } },
      { type: 'message_stop' }
    ];
    const activity: ModelStreamActivity[] = [];
    const events = await nativeEvents('ANTHROPIC_MESSAGES', source, activity);
    expect(activity.filter((kind) => kind !== 'parsedEvents')).toEqual([
      'reasoningDeltas',
      { kind: 'toolInput', call: { toolName: 'read' }, blank: false }
    ]);
    const progress = events.filter((event) => event.type === 'output.delta');
    expect(progress).toEqual([{ type: 'output.delta' }, { type: 'output.delta' }]);
    expect(events.filter((event) => event.type === 'output.started')).toHaveLength(2);
    expect(events.every((event) => modelStreamEventObservedAt(event) !== undefined)).toBe(true);
    const end = events.find((event) => event.type === 'output.completed');
    const finalUsage = events.find((event) => event.type === 'usage' && event.final === true);
    expect(finalUsage).toBeDefined();
    expect(modelStreamEventObservedAt(end)).toBe(modelStreamEventObservedAt(finalUsage));
    expect(progress.every((event) => modelStreamEventObservedAt(event) !== undefined)).toBe(true);
    expect(JSON.stringify(progress)).not.toContain('Private reasoning');
    expect(JSON.stringify(progress)).not.toContain('private-signature');
    expect(events.findIndex((event) => event.type === 'output.delta')).toBeLessThan(
      events.findIndex((event) => event.type === 'reasoning.completed')
    );
    expect(events.find((event) => event.type === 'client_tool.call')).toMatchObject({
      callId: 'tool',
      arguments: { reads: [] }
    });
  });

  it('counts Anthropic input for missing and non-tool blocks without attributing it', async () => {
    const activity: ModelStreamActivity[] = [];
    const events = await nativeEvents(
      'ANTHROPIC_MESSAGES',
      [
        {
          type: 'message_start',
          message: { id: 'reply', usage: { input_tokens: 10, output_tokens: 0 } }
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        ...[0, 42].map((index) => ({
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: ' ' }
        })),
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } },
        { type: 'message_stop' }
      ],
      activity
    );
    expect(activity.filter((value) => typeof value !== 'string')).toStrictEqual([
      { kind: 'toolInput', call: undefined, blank: true },
      { kind: 'toolInput', call: undefined, blank: true }
    ]);
    // Only the existing block contributes to the generation watchdog.
    expect(events.filter((event) => event.type === 'output.delta')).toHaveLength(1);
  });

  it('does not expose undeclared tool names or attribute orphaned deltas to the preceding call', async () => {
    const activity: ModelStreamActivity[] = [];
    await nativeEvents(
      'OPENAI_RESPONSES',
      [
        { type: 'response.created', response: { id: 'reply' } },
        {
          type: 'response.output_item.added',
          item: { type: 'function_call', id: 'private-id', name: 'private_name' }
        },
        {
          type: 'response.function_call_arguments.delta',
          item_id: 'private-id',
          delta: 'private input'
        },
        { type: 'response.function_call_arguments.delta', item_id: 'missing', delta: ' ' },
        {
          type: 'response.completed',
          response: { id: 'reply', output: [], usage: { input_tokens: 10, output_tokens: 10 } }
        }
      ],
      activity
    );
    expect(activity.filter((value) => typeof value !== 'string')).toStrictEqual([
      { kind: 'toolInput', call: { toolName: undefined }, blank: false },
      { kind: 'toolInput', call: undefined, blank: true }
    ]);
  });

  it('observes Responses reasoning, function and custom input without exposing delta content', async () => {
    const source = [
      { type: 'response.created', response: { id: 'reply' } },
      { type: 'response.output_item.added', item: { id: 'thinking', type: 'reasoning' } },
      { type: 'response.reasoning_summary_text.delta', item_id: 'thinking', delta: '' },
      { type: 'response.reasoning_text.delta', item_id: 'thinking', delta: '' },
      { type: 'response.reasoning_text.delta', item_id: 'thinking', delta: 'Private reasoning.' },
      {
        type: 'response.reasoning_summary_text.delta',
        item_id: 'thinking',
        delta: 'Private reasoning.'
      },
      {
        type: 'response.output_item.added',
        item: { id: 'function', type: 'function_call', name: 'read', call_id: 'read' }
      },
      {
        type: 'response.function_call_arguments.delta',
        item_id: 'function',
        delta: '{"reads":[]}'
      },
      {
        type: 'response.output_item.added',
        item: { id: 'custom', type: 'custom_tool_call', name: 'run_command', call_id: 'exec' }
      },
      { type: 'response.custom_tool_call_input.delta', item_id: 'custom', delta: '' },
      { type: 'response.custom_tool_call_input.delta', item_id: 'custom', delta: '  ' },
      { type: 'response.custom_tool_call_input.delta', item_id: 'custom', delta: 'command source' },
      {
        type: 'response.completed',
        response: { id: 'reply', output: [], usage: { input_tokens: 10, output_tokens: 10 } }
      }
    ];
    const activity: ModelStreamActivity[] = [];
    const events = await nativeEvents('OPENAI_RESPONSES', source, activity);
    expect(activity.filter((kind) => kind !== 'parsedEvents')).toEqual([
      'reasoningDeltas',
      'summaryDeltas',
      { kind: 'toolInput', call: { toolName: 'read' }, blank: false },
      { kind: 'toolInput', call: { toolName: 'run_command' }, blank: true },
      { kind: 'toolInput', call: { toolName: 'run_command' }, blank: false }
    ]);
    const progress = events.filter((event) => event.type === 'output.delta');
    expect(progress).toEqual([
      { type: 'output.delta' },
      { type: 'output.delta' },
      { type: 'output.delta' },
      { type: 'output.delta' },
      { type: 'output.delta' }
    ]);
    expect(progress.every((event) => modelStreamEventObservedAt(event) !== undefined)).toBe(true);
    expect(events.filter((event) => event.type === 'output.started')).toHaveLength(3);
    expect(events.every((event) => modelStreamEventObservedAt(event) !== undefined)).toBe(true);
    const end = events.find((event) => event.type === 'output.completed');
    const finalUsage = events.find((event) => event.type === 'usage' && event.final === true);
    expect(finalUsage).toBeDefined();
    expect(modelStreamEventObservedAt(end)).toBe(modelStreamEventObservedAt(finalUsage));
    expect(JSON.stringify(events)).not.toContain('Private reasoning');
    expect(JSON.stringify(progress)).not.toContain('reads');
    expect(JSON.stringify(progress)).not.toContain('command source');
  });

  it('pauses Anthropic hosted execution only after server-tool argument generation', async () => {
    const events = await nativeEvents('ANTHROPIC_MESSAGES', [
      { type: 'message_start', message: { id: 'hosted', usage: { input_tokens: 10 } } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'server_tool_use', id: 'web', name: 'web_search', input: {} }
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"query":"example"}' }
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'pause_turn' }, usage: { output_tokens: 10 } },
      { type: 'message_stop' }
    ]);
    const generated = events.findIndex((event) => event.type === 'output.delta');
    const paused = events.findIndex((event) => event.type === 'output.paused');
    expect(paused).toBeGreaterThan(generated);
    expect(modelStreamEventObservedAt(events[paused])).toBeDefined();
  });

  it('pauses Responses hosted search at its execution boundary', async () => {
    const events = await nativeEvents('OPENAI_RESPONSES', [
      { type: 'response.created', response: { id: 'hosted' } },
      { type: 'response.output_item.added', item: { id: 'thinking', type: 'reasoning' } },
      { type: 'response.web_search_call.in_progress', item_id: 'web' },
      { type: 'response.web_search_call.searching', item_id: 'web' },
      {
        type: 'response.completed',
        response: { id: 'hosted', output: [], usage: { output_tokens: 10 } }
      }
    ]);
    expect(events.filter((event) => event.type === 'output.paused')).toHaveLength(1);
    const paused = events.find((event) => event.type === 'output.paused');
    expect(modelStreamEventObservedAt(paused)).toBeDefined();
  });
});
