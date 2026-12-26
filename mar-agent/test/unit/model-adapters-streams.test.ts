import { servers, sseServer, configuration, collect } from './support/model-adapters-fixture.js';
import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { AnthropicMessagesAdapter } from '../../src/model/anthropic-messages.js';
import { OpenAiResponsesAdapter } from '../../src/model/openai-responses.js';
import { type ModelEvent } from '../../src/model/contracts.js';
import { modelRetryDelay } from '../../src/model/http.js';

async function sequencedSseServer(
  attempts: readonly (readonly unknown[])[],
  options: {
    retryAfter?: string;
    afterResponse?: (requestCount: number) => void;
  } = {}
) {
  let requests = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      const events = attempts[Math.min(requests, attempts.length - 1)] ?? [];
      requests++;
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'retry-after': options.retryAfter ?? '0'
      });
      response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
      options.afterResponse?.(requests);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('server unavailable');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requestCount: () => requests
  };
}

describe('model adapters', () => {
  it('retries an OpenAI stream that ends before a semantic event and emits only the successful attempt', async () => {
    const patch = '*** Begin Patch\n*** Add File: added.txt\n+added\n*** End Patch';
    const server = await sequencedSseServer([
      [
        { type: 'response.created', response: { id: 'resp_dropped' } },
        {
          type: 'response.output_item.added',
          item: {
            id: 'custom_patch_dropped',
            type: 'custom_tool_call',
            call_id: 'call_patch_dropped',
            name: 'apply_patch'
          }
        },
        {
          type: 'response.custom_tool_call_input.delta',
          item_id: 'custom_patch_dropped',
          delta: patch.slice(0, 24)
        }
      ],
      [
        { type: 'response.created', response: { id: 'resp_recovered' } },
        {
          type: 'response.output_item.added',
          item: {
            id: 'custom_patch_recovered',
            type: 'custom_tool_call',
            call_id: 'call_patch_recovered',
            name: 'apply_patch'
          }
        },
        {
          type: 'response.custom_tool_call_input.done',
          item_id: 'custom_patch_recovered',
          input: patch
        },
        {
          type: 'response.output_item.done',
          item: {
            id: 'custom_patch_recovered',
            type: 'custom_tool_call',
            call_id: 'call_patch_recovered',
            name: 'apply_patch',
            input: patch
          }
        },
        { type: 'response.completed', response: { id: 'resp_recovered', usage: {} } }
      ]
    ]);

    const events = await collect(
      new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', server.baseUrl)).start(
        { system: 'system', messages: [{ role: 'user', content: 'write it' }], tools: [] },
        new AbortController().signal
      )
    );

    expect(server.requestCount()).toBe(2);
    expect(events.filter((event) => event.type === 'response.started')).toEqual([
      { type: 'response.started', responseId: 'resp_recovered' }
    ]);
    expect(
      events.filter((event) => event.type === 'output.delta' || event.type === 'output.reset')
    ).toEqual([{ type: 'output.delta' }, { type: 'output.reset' }]);
    expect(events.filter((event) => event.type === 'client_tool.call')).toEqual([
      {
        type: 'client_tool.call',
        callId: 'call_patch_recovered',
        name: 'apply_patch',
        arguments: patch,
        inputMode: 'freeform'
      }
    ]);
    expect(events).toContainEqual({ type: 'completed', reason: 'completed' });
  });
  it('fails an OpenAI stream after the bounded early EOF retry budget is exhausted', async () => {
    const server = await sequencedSseServer([
      [{ type: 'response.created', response: { id: 'resp_incomplete' } }]
    ]);

    await expect(
      collect(
        new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', server.baseUrl)).start(
          { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
          new AbortController().signal
        )
      )
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_MODEL_PROTOCOL_ERROR',
      retryable: true
    });
    expect(server.requestCount()).toBe(5);
  });
  it('does not replay an OpenAI stream after a semantic event was emitted', async () => {
    const server = await sequencedSseServer([
      [
        { type: 'response.created', response: { id: 'resp_visible' } },
        {
          type: 'response.output_item.added',
          item: { id: 'msg_visible', type: 'message', role: 'assistant' }
        },
        {
          type: 'response.output_text.delta',
          item_id: 'msg_visible',
          phase: 'commentary',
          delta: 'visible'
        }
      ]
    ]);
    const emitted: ModelEvent[] = [];

    await expect(
      (async () => {
        for await (const event of new OpenAiResponsesAdapter(
          configuration('OPENAI_RESPONSES', server.baseUrl)
        ).start(
          { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
          new AbortController().signal
        ))
          emitted.push(event);
      })()
    ).rejects.toMatchObject({ code: 'MAR_AGENT_MODEL_PROTOCOL_ERROR' });

    expect(server.requestCount()).toBe(1);
    expect(emitted).toContainEqual({
      type: 'text.delta',
      itemId: 'msg_visible',
      phase: 'commentary',
      delta: 'visible'
    });
  });
  it('keeps completed commentary once and drops unfinished Patch input before an early EOF', async () => {
    const server = await sequencedSseServer([
      [
        { type: 'response.created', response: { id: 'resp_commentary_patch' } },
        {
          type: 'response.output_item.added',
          item: {
            id: 'msg_commentary',
            type: 'message',
            role: 'assistant',
            phase: 'commentary'
          }
        },
        {
          type: 'response.output_text.delta',
          item_id: 'msg_commentary',
          phase: 'commentary',
          delta: 'Preparing the document structure.'
        },
        {
          type: 'response.output_text.done',
          item_id: 'msg_commentary',
          phase: 'commentary',
          text: 'Preparing the document structure.'
        },
        ...Array(2).fill({
          type: 'response.output_item.done',
          item: {
            id: 'msg_commentary',
            type: 'message',
            role: 'assistant',
            phase: 'commentary',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Preparing the document structure.' }]
          }
        }),
        {
          type: 'response.output_item.added',
          item: {
            id: 'custom_patch_incomplete',
            type: 'custom_tool_call',
            call_id: 'call_patch_incomplete',
            name: 'apply_patch'
          }
        },
        {
          type: 'response.custom_tool_call_input.delta',
          item_id: 'custom_patch_incomplete',
          delta: '*** Begin Patch\n*** Add File: unfinished.txt'
        }
      ]
    ]);
    const emitted: ModelEvent[] = [];

    await expect(
      (async () => {
        for await (const event of new OpenAiResponsesAdapter(
          configuration('OPENAI_RESPONSES', server.baseUrl)
        ).start(
          { system: 'system', messages: [{ role: 'user', content: 'write it' }], tools: [] },
          new AbortController().signal
        ))
          emitted.push(event);
      })()
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_MODEL_PROTOCOL_ERROR',
      details: { reason: 'OPENAI_RESPONSES_EARLY_EOF' }
    });

    expect(server.requestCount()).toBe(1);
    expect(emitted.filter((event) => event.type === 'text.completed')).toEqual([
      {
        type: 'text.completed',
        itemId: 'msg_commentary',
        phase: 'commentary',
        text: 'Preparing the document structure.'
      }
    ]);
    expect(emitted.filter((event) => event.type === 'response.item')).toEqual([
      expect.objectContaining({
        type: 'response.item',
        provider: 'OPENAI_RESPONSES',
        item: expect.objectContaining({ id: 'msg_commentary', status: 'completed' })
      })
    ]);
    expect(emitted.some((event) => event.type === 'client_tool.call')).toBe(false);
  });
  it('cancels during OpenAI early EOF backoff without starting another request', async () => {
    const controller = new AbortController();
    const server = await sequencedSseServer(
      [[{ type: 'response.created', response: { id: 'resp_cancel' } }]],
      {
        retryAfter: '30',
        afterResponse: (requestCount) => {
          if (requestCount === 1)
            setImmediate(() => controller.abort(new Error('cancelled during retry backoff')));
        }
      }
    );

    await expect(
      collect(
        new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', server.baseUrl)).start(
          { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
          controller.signal
        )
      )
    ).rejects.toBeTruthy();
    expect(controller.signal.aborted).toBe(true);
    expect(server.requestCount()).toBe(1);
  });
  it('retries an OpenAI stream overload error before any semantic event', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(modelRetryDelay(null, 0)).toBe(6500);
    expect(modelRetryDelay('invalid', 1)).toBe(11500);
    expect(modelRetryDelay('0', 2)).toBe(0);
    expect(modelRetryDelay('5', 2)).toBe(5000);
    expect(modelRetryDelay('60', 2)).toBe(30000);
    const server = await sequencedSseServer([
      [
        { type: 'response.created', response: { id: 'resp_dropped' } },
        {
          type: 'error',
          code: 'server_is_overloaded',
          message: 'Our servers are currently overloaded. Please try again later.'
        }
      ],
      [
        { type: 'response.created', response: { id: 'resp_recovered' } },
        {
          type: 'response.output_item.added',
          item: { id: 'msg_recovered', type: 'message', role: 'assistant', phase: 'final_answer' }
        },
        {
          type: 'response.output_text.delta',
          item_id: 'msg_recovered',
          phase: 'final_answer',
          delta: 'recovered'
        },
        { type: 'response.completed', response: { id: 'resp_recovered', usage: {} } }
      ]
    ]);

    const events = await collect(
      new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', server.baseUrl)).start(
        { system: 'system', messages: [{ role: 'user', content: 'write it' }], tools: [] },
        new AbortController().signal
      )
    );

    expect(server.requestCount()).toBe(2);
    expect(events.filter((event) => event.type === 'response.started')).toEqual([
      { type: 'response.started', responseId: 'resp_recovered' }
    ]);
    expect(events).toContainEqual({
      type: 'text.delta',
      itemId: 'msg_recovered',
      phase: 'final_answer',
      delta: 'recovered'
    });
    expect(events).toContainEqual({ type: 'completed', reason: 'completed' });
  });
  it('preserves an OpenAI stream overload error after the bounded retry budget is exhausted', async () => {
    const server = await sequencedSseServer([
      [
        {
          type: 'error',
          code: 'system_cpu_overloaded',
          message: 'system cpu overloaded (current: 91.6%, threshold: 90%)'
        }
      ]
    ]);

    await expect(
      collect(
        new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', server.baseUrl)).start(
          { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
          new AbortController().signal
        )
      )
    ).rejects.toMatchObject({
      code: 'system_cpu_overloaded',
      message: 'system_cpu_overloaded: system cpu overloaded (current: 91.6%, threshold: 90%)',
      retryable: true
    });
    expect(server.requestCount()).toBe(5);
  });
  it('does not replay an OpenAI stream overload error after a semantic event was emitted', async () => {
    const server = await sequencedSseServer([
      [
        { type: 'response.created', response: { id: 'resp_visible' } },
        {
          type: 'response.output_item.added',
          item: { id: 'msg_visible', type: 'message', role: 'assistant', phase: 'commentary' }
        },
        {
          type: 'response.output_text.delta',
          item_id: 'msg_visible',
          phase: 'commentary',
          delta: 'visible'
        },
        {
          type: 'error',
          code: 'system_cpu_overloaded',
          message: 'system cpu overloaded (current: 91.6%, threshold: 90%)'
        }
      ]
    ]);
    const emitted: ModelEvent[] = [];

    await expect(
      (async () => {
        for await (const event of new OpenAiResponsesAdapter(
          configuration('OPENAI_RESPONSES', server.baseUrl)
        ).start(
          { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
          new AbortController().signal
        ))
          emitted.push(event);
      })()
    ).rejects.toMatchObject({ code: 'system_cpu_overloaded' });

    expect(server.requestCount()).toBe(1);
    expect(emitted).toContainEqual({
      type: 'text.delta',
      itemId: 'msg_visible',
      phase: 'commentary',
      delta: 'visible'
    });
  });
  it.each([false, true])(
    'retries an Anthropic stream overload error before any semantic event (native Compact=%s)',
    async (compact) => {
      const server = await sequencedSseServer([
        [
          { type: 'message_start', message: { id: 'msg_dropped', usage: { input_tokens: 1 } } },
          {
            type: 'error',
            error: {
              type: 'system_cpu_overloaded',
              message: 'system cpu overloaded (current: 91.6%, threshold: 90%)'
            }
          }
        ],
        [
          { type: 'message_start', message: { id: 'msg_recovered', usage: { input_tokens: 1 } } },
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', id: 'blk_recovered', text: 'recovered' }
          },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 1 }
          },
          { type: 'message_stop' }
        ]
      ]);

      const events = await collect(
        new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', server.baseUrl)).start(
          compact
            ? {
                system: 'system',
                messages: [{ role: 'user', contextKind: 'compact_control', content: 'Summarize.' }],
                tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }],
                toolChoice: 'none',
                preserveToolChoiceForCache: true
              }
            : { system: 'system', messages: [{ role: 'user', content: 'write it' }], tools: [] },
          new AbortController().signal
        )
      );

      expect(server.requestCount()).toBe(2);
      expect(events.filter((event) => event.type === 'response.started')).toEqual([
        { type: 'response.started', responseId: 'msg_recovered' }
      ]);
      expect(events).toContainEqual({
        type: 'text.delta',
        itemId: 'blk_recovered',
        phase: 'commentary',
        delta: 'recovered'
      });
      expect(events).toContainEqual({ type: 'completed', reason: 'completed' });
    }
  );
  it('preserves an Anthropic stream overload error after the bounded retry budget is exhausted', async () => {
    const server = await sequencedSseServer([
      [
        {
          type: 'error',
          error: {
            type: 'system_cpu_overloaded',
            message: 'system cpu overloaded (current: 91.6%, threshold: 90%)'
          }
        }
      ]
    ]);

    await expect(
      collect(
        new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', server.baseUrl)).start(
          { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
          new AbortController().signal
        )
      )
    ).rejects.toMatchObject({
      code: 'system_cpu_overloaded',
      message: 'system_cpu_overloaded: system cpu overloaded (current: 91.6%, threshold: 90%)',
      retryable: true
    });
    expect(server.requestCount()).toBe(5);
  });
  it('does not replay an Anthropic stream overload error after a semantic event was emitted', async () => {
    const server = await sequencedSseServer([
      [
        { type: 'message_start', message: { id: 'msg_visible', usage: { input_tokens: 1 } } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', id: 'blk_visible', text: 'visible' }
        },
        {
          type: 'error',
          error: {
            type: 'system_cpu_overloaded',
            message: 'system cpu overloaded (current: 91.6%, threshold: 90%)'
          }
        }
      ]
    ]);
    const emitted: ModelEvent[] = [];

    await expect(
      (async () => {
        for await (const event of new AnthropicMessagesAdapter(
          configuration('ANTHROPIC_MESSAGES', server.baseUrl)
        ).start(
          { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
          new AbortController().signal
        ))
          emitted.push(event);
      })()
    ).rejects.toMatchObject({ code: 'system_cpu_overloaded' });

    expect(server.requestCount()).toBe(1);
    expect(emitted).toContainEqual({
      type: 'text.delta',
      itemId: 'blk_visible',
      phase: 'commentary',
      delta: 'visible'
    });
  });
  it('sends Codex Fast only when enabled on the model', async () => {
    const tiers: unknown[] = [];
    const baseUrl = await sseServer(
      [
        { type: 'response.created', response: { id: 'resp_fast' } },
        {
          type: 'response.output_item.done',
          item: {
            id: 'msg_fast',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'ok' }]
          }
        },
        { type: 'response.completed', response: { id: 'resp_fast' } }
      ],
      (body) => {
        tiers.push((body as Record<string, unknown>).service_tier);
      }
    );
    const request = {
      system: 'system',
      messages: [{ role: 'user' as const, content: 'hello' }],
      tools: []
    };
    const modes = [
      {},
      { fastMode: false },
      { fastMode: true },
      ...(['auto', 'default', 'flex', 'priority', 'fast', 'ultrafast'] as const).map(
        (serviceTier) => ({ serviceTier })
      ),
      { fastMode: true, serviceTier: 'default' as const }
    ];
    for (const mode of modes) {
      const model = { ...configuration('OPENAI_RESPONSES', baseUrl), ...mode };
      await collect(new OpenAiResponsesAdapter(model).start(request, new AbortController().signal));
    }
    expect(tiers).toEqual([
      undefined,
      undefined,
      'priority',
      'auto',
      'default',
      'flex',
      'priority',
      'fast',
      'ultrafast',
      'default'
    ]);
  });
  it('retains hosted web identity and search details through output-item completion', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'response.created', response: { id: 'resp_web' } },
        {
          type: 'response.output_item.added',
          item: { id: 'ws_1', type: 'web_search_call', status: 'in_progress' }
        },
        { type: 'response.web_search_call.searching', item_id: 'ws_1' },
        {
          type: 'response.output_item.done',
          item: {
            id: 'ws_1',
            type: 'web_search_call',
            status: 'completed',
            action: {
              type: 'search',
              queries: ['first query', 'second query'],
              sources: [
                { url: 'https://example.test/one', title: 'First source' },
                { url: 'https://example.test/two' }
              ]
            }
          }
        },
        { type: 'response.web_search_call.completed', item_id: 'ws_1' },
        {
          type: 'response.output_item.done',
          item: {
            id: 'ws_2',
            type: 'web_search_call',
            action: {
              type: 'search',
              query: 'another search',
              sources: Array.from({ length: 21 }, (_, index) => ({
                url: `https://example.test/${index}`
              }))
            }
          }
        },
        { type: 'response.completed', response: { id: 'resp_web' } }
      ],
      (body) => {
        expect(body).toMatchObject({
          include: ['reasoning.encrypted_content', 'web_search_call.action.sources']
        });
      }
    );
    const events = await collect(
      new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', baseUrl)).start(
        { system: 'system', messages: [{ role: 'user', content: 'Search' }], tools: [] },
        new AbortController().signal
      )
    );
    expect(
      events.filter((event) => event.type === 'hosted_tool' && event.itemId === 'ws_1')
    ).toEqual([
      expect.objectContaining({ itemId: 'ws_1', status: 'RUNNING' }),
      expect.objectContaining({ itemId: 'ws_1', status: 'RUNNING' }),
      expect.objectContaining({
        itemId: 'ws_1',
        status: 'COMPLETED',
        summary: {
          query: 'first query\nsecond query',
          sources: [
            { url: 'https://example.test/one', title: 'First source' },
            { url: 'https://example.test/two' }
          ]
        }
      }),
      expect.objectContaining({
        itemId: 'ws_1',
        status: 'COMPLETED',
        summary: {
          query: 'first query\nsecond query',
          sources: [
            { url: 'https://example.test/one', title: 'First source' },
            { url: 'https://example.test/two' }
          ]
        }
      })
    ]);
    const otherSearch = events.find(
      (event) => event.type === 'hosted_tool' && event.itemId === 'ws_2'
    );
    expect(otherSearch).toMatchObject({
      type: 'hosted_tool',
      itemId: 'ws_2',
      status: 'COMPLETED',
      summary: { query: 'another search', sourcesTruncated: true }
    });
    if (otherSearch?.type === 'hosted_tool') {
      expect(otherSearch.summary.sources).toHaveLength(20);
      expect(otherSearch.summary.sources?.at(-1)).toEqual({ url: 'https://example.test/19' });
    }
  });
  it('preserves native hosted web tool names and action parameters without exposing provider fields', async () => {
    const actions = [
      { type: 'search', query: 'single query' },
      { type: 'search', queries: ['first query', 'second query'] },
      { type: 'open_page', url: 'https://example.test/page' },
      { type: 'find_in_page', url: 'https://example.test/page', pattern: 'exact phrase' },
      { type: 'open_page' }
    ];
    const baseUrl = await sseServer(
      [
        ...actions.flatMap((action, index) => [
          {
            type: 'response.output_item.done',
            item: {
              id: `ws_native_${index}`,
              type: 'web_search_call',
              status: 'completed',
              action: { ...action, unknown_provider_field: 'not public' }
            }
          },
          { type: 'response.web_search_call.completed', item_id: `ws_native_${index}` }
        ]),
        { type: 'response.completed', response: { id: 'resp_native_web' } }
      ],
      () => {}
    );
    const events = await collect(
      new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', baseUrl)).start(
        { system: 'system', messages: [{ role: 'user', content: 'Search' }], tools: [] },
        new AbortController().signal
      )
    );
    for (const [index, action] of actions.entries()) {
      const hosted = events.filter(
        (event) => event.type === 'hosted_tool' && event.itemId === `ws_native_${index}`
      );
      expect(hosted).toHaveLength(2);
      for (const event of hosted) {
        expect(event).toMatchObject({ toolName: 'web_search', input: action, status: 'COMPLETED' });
        expect(event).not.toHaveProperty('input.unknown_provider_field');
      }
    }
  });
  it('bounds hosted web action input and marks truncation without losing native identity', async () => {
    const baseUrl = await sseServer(
      [
        {
          type: 'response.output_item.done',
          item: {
            id: 'ws_long',
            type: 'web_search_call',
            action: {
              type: 'find_in_page',
              url: 'https://example.test/' + 'x'.repeat(2_048),
              pattern: 'p'.repeat(10_001),
              queries: Array.from({ length: 11 }, () => 'q'.repeat(10_001))
            }
          }
        },
        { type: 'response.web_search_call.completed', item_id: 'ws_long' },
        { type: 'response.completed', response: { id: 'resp_long_web' } }
      ],
      () => {}
    );
    const events = await collect(
      new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', baseUrl)).start(
        { system: 'system', messages: [{ role: 'user', content: 'Search' }], tools: [] },
        new AbortController().signal
      )
    );
    const hosted = events.filter((event) => event.type === 'hosted_tool');
    expect(hosted).toHaveLength(2);
    for (const event of hosted) {
      expect(event).toMatchObject({ toolName: 'web_search', truncated: true });
      if (event.type !== 'hosted_tool') continue;
      expect(event.input?.type).toBe('find_in_page');
      expect((event.input?.url as string).length).toBe(2_048);
      expect((event.input?.pattern as string).length).toBe(10_000);
      expect(event.input?.queries).toHaveLength(10);
      expect((event.input?.queries as string[])[0]).toHaveLength(10_000);
      expect(event).not.toHaveProperty('output');
    }
  });
  it('updates Anthropic hosted search input while running and completes the same tool', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'message_start', message: { id: 'msg_hosted', usage: { input_tokens: 1 } } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'server_tool_use', id: 'srv_1', name: 'web_search' }
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"query":"current news"}' }
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'content_block_start',
          index: 1,
          content_block: {
            type: 'web_search_tool_result',
            tool_use_id: 'srv_1',
            content: [{ type: 'web_search_result', url: 'https://example.test', title: 'Result' }]
          }
        },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' }
      ],
      () => {}
    );
    const events = await collect(
      new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
        { system: 'system', messages: [{ role: 'user', content: 'Search' }], tools: [] },
        new AbortController().signal
      )
    );
    expect(events.filter((event) => event.type === 'hosted_tool')).toEqual([
      {
        type: 'hosted_tool',
        itemId: 'srv_1',
        kind: 'WEB_SEARCH',
        toolName: 'web_search',
        status: 'RUNNING',
        summary: {}
      },
      {
        type: 'hosted_tool',
        itemId: 'srv_1',
        kind: 'WEB_SEARCH',
        toolName: 'web_search',
        input: { query: 'current news' },
        status: 'RUNNING',
        summary: { query: 'current news' }
      },
      {
        type: 'hosted_tool',
        itemId: 'srv_1',
        kind: 'WEB_SEARCH',
        toolName: 'web_search',
        input: { query: 'current news' },
        output: { sources: [{ url: 'https://example.test', title: 'Result' }] },
        status: 'COMPLETED',
        summary: {
          query: 'current news',
          sources: [{ url: 'https://example.test', title: 'Result' }]
        }
      }
    ]);
  });
  it('shows initial Anthropic hosted input and marks a server tool error as failed', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'message_start', message: { id: 'msg_failed', usage: { input_tokens: 1 } } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'server_tool_use',
            id: 'srv_failed',
            name: 'web_fetch',
            input: { url: 'https://example.test/page' }
          }
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'content_block_start',
          index: 1,
          content_block: {
            type: 'web_fetch_tool_result',
            tool_use_id: 'srv_failed',
            content: { type: 'web_fetch_tool_result_error', error_code: 'max_uses_exceeded' }
          }
        },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' }
      ],
      () => {}
    );
    const events = await collect(
      new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
        { system: 'system', messages: [{ role: 'user', content: 'Fetch' }], tools: [] },
        new AbortController().signal
      )
    );
    expect(events.filter((event) => event.type === 'hosted_tool')).toEqual([
      {
        type: 'hosted_tool',
        itemId: 'srv_failed',
        kind: 'WEB_FETCH',
        toolName: 'web_fetch',
        input: { url: 'https://example.test/page' },
        status: 'RUNNING',
        summary: { url: 'https://example.test/page' }
      },
      {
        type: 'hosted_tool',
        itemId: 'srv_failed',
        kind: 'WEB_FETCH',
        toolName: 'web_fetch',
        input: { url: 'https://example.test/page' },
        status: 'FAILED',
        summary: { url: 'https://example.test/page' }
      }
    ]);
  });
});
