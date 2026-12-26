import { servers, sseServer, configuration, collect } from './support/model-adapters-fixture.js';
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { AnthropicMessagesAdapter } from '../../src/model/anthropic-messages.js';
import { OpenAiResponsesAdapter } from '../../src/model/openai-responses.js';

describe('model adapters', () => {
  it('normalizes OpenAI text, function calls, hosted web and usage', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'response.created', response: { id: 'resp_1' } },
        {
          type: 'response.output_item.added',
          item: { id: 'msg_1', type: 'message', role: 'assistant' }
        },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'hello' },
        { type: 'response.output_text.done', item_id: 'msg_1', text: 'hello' },
        {
          type: 'response.output_item.done',
          item: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            phase: 'commentary',
            content: [{ type: 'output_text', text: 'hello' }]
          }
        },
        { type: 'response.output_text.done', item_id: 'msg_1', text: 'hello' },
        {
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            id: 'call_item_1',
            call_id: 'call_1',
            name: 'read',
            arguments: '{"path":"a"}'
          }
        },
        {
          type: 'response.output_item.done',
          item: {
            id: 'web_1',
            type: 'web_search_call',
            action: { type: 'open_page', url: 'https://example.test' }
          }
        },
        {
          type: 'response.output_text.annotation.added',
          item_id: 'msg_1',
          annotation_index: 0,
          annotation: { type: 'url_citation', url: 'https://example.test', title: 'Example' }
        },
        {
          type: 'response.completed',
          response: {
            usage: {
              input_tokens: 10,
              output_tokens: 3,
              codex_rollout_budget_units: 17,
              input_tokens_details: { cached_tokens: 6, cache_write_tokens: 2 }
            }
          }
        }
      ],
      (body, headers) => {
        expect(headers.authorization).toBe('Bearer test-key');
        expect(headers['user-agent']).toMatch(/^MyAgentRoam\/.+ \(.+; .+\)$/);
        expect(headers['session-id']).toBe('session-cache-key');
        expect(headers['thread-id']).toBe('session-cache-key');
        expect(headers['x-client-request-id']).toMatch(/^[0-9a-f-]{36}$/);
        expect(headers['x-client-request-id']).not.toBe('session-cache-key');
        expect(headers.session_id).toBeUndefined();
        expect(body).toMatchObject({
          model: 'coding',
          stream: true,
          store: false,
          text: { verbosity: 'low' },
          prompt_cache_key: 'session-cache-key',
          include: ['reasoning.encrypted_content', 'web_search_call.action.sources'],
          parallel_tool_calls: true,
          reasoning: { effort: 'high', summary: 'auto' },
          tools: expect.arrayContaining([
            expect.objectContaining({
              type: 'function',
              name: 'read',
              strict: true,
              parameters: expect.objectContaining({
                required: ['offset', 'path'],
                properties: expect.objectContaining({
                  offset: expect.objectContaining({ type: ['integer', 'null'] })
                })
              })
            }),
            expect.objectContaining({ type: 'web_search' })
          ])
        });
        expect(body).not.toHaveProperty('max_output_tokens');
        expect(body).not.toHaveProperty('tools.0.parameters.propertyNames');
        expect(body).not.toHaveProperty('tools.0.parameters.properties.offset.propertyNames');
        const users = (
          body as { input?: Array<{ role?: string; content?: unknown }> }
        ).input?.filter((item) => item.role === 'user');
        expect(users).toHaveLength(1);
        expect(users?.[0]?.content).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'input_image',
              image_url: 'data:image/png;base64,aW1hZ2U='
            })
          ])
        );
      }
    );
    const events = await collect(
      new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', baseUrl)).start(
        {
          system: 'system',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [
            {
              name: 'read',
              description: 'Read',
              inputSchema: {
                type: 'object',
                propertyNames: { pattern: '^[a-z]+$' },
                properties: {
                  path: { type: 'string' },
                  offset: { type: 'integer', propertyNames: { pattern: '^[a-z]+$' } }
                },
                required: ['path'],
                additionalProperties: false
              }
            }
          ],
          reasoningEffort: 'high',
          promptCacheKey: 'session-cache-key',
          images: [{ mimeType: 'image/png', dataBase64: 'aW1hZ2U=' }]
        },
        new AbortController().signal
      )
    );
    expect(events).toEqual(
      expect.arrayContaining([
        { type: 'response.started', responseId: 'resp_1' },
        { type: 'text.delta', itemId: 'msg_1', phase: 'commentary', delta: 'hello' },
        { type: 'text.completed', itemId: 'msg_1', phase: 'commentary', text: 'hello' },
        { type: 'client_tool.call', callId: 'call_1', name: 'read', arguments: { path: 'a' } },
        expect.objectContaining({
          type: 'hosted_tool',
          itemId: 'web_1',
          kind: 'WEB_FETCH',
          summary: { url: 'https://example.test' }
        }),
        expect.objectContaining({
          type: 'citation',
          citation: expect.objectContaining({ url: 'https://example.test' })
        }),
        expect.objectContaining({
          type: 'usage',
          usage: expect.objectContaining({
            inputTokens: 10,
            contextInputTokens: 10,
            outputTokens: 3,
            cacheReadTokens: 6,
            cacheWriteTokens: 2,
            rolloutBudgetUnits: 17
          })
        })
      ])
    );
    expect(
      events.filter((event) => event.type === 'text.completed' && event.itemId === 'msg_1')
    ).toHaveLength(1);

    const compactBaseUrl = await sseServer(
      [
        { type: 'response.created', response: { id: 'resp_compact' } },
        {
          type: 'response.completed',
          response: { usage: { input_tokens: 10, output_tokens: 3 } }
        }
      ],
      (body) => {
        expect(body).toMatchObject({ tools: [], include: ['reasoning.encrypted_content'] });
      }
    );
    await collect(
      new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', compactBaseUrl)).start(
        {
          system: '# Compaction contract',
          messages: [{ role: 'user', content: 'compact the current context' }],
          tools: [
            {
              name: 'read',
              description: 'Read',
              inputSchema: { type: 'object', properties: {}, additionalProperties: false }
            }
          ],
          allowTools: false
        },
        new AbortController().signal
      )
    );
  });
  it('rejects invalid OpenAI rollout budget units', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'response.created', response: { id: 'resp_invalid_budget' } },
        {
          type: 'response.completed',
          response: { usage: { codex_rollout_budget_units: -1 } }
        }
      ],
      () => undefined
    );

    await expect(
      collect(
        new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', baseUrl)).start(
          { system: 'system', messages: [{ role: 'user', content: 'hi' }], tools: [] },
          new AbortController().signal
        )
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_MODEL_PROTOCOL_ERROR' });
  });
  it('preserves the Responses tool catalog while prohibiting all tool calls', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'response.created', response: { id: 'resp_no_tools' } },
        {
          type: 'response.completed',
          response: { usage: { input_tokens: 10, output_tokens: 3 } }
        }
      ],
      (body) => {
        expect(body).toMatchObject({
          tool_choice: 'none',
          include: ['reasoning.encrypted_content'],
          tools: [
            expect.objectContaining({ type: 'function', name: 'read' }),
            { type: 'web_search' }
          ]
        });
      }
    );
    await collect(
      new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', baseUrl)).start(
        {
          system: 'stable system',
          messages: [{ role: 'user', content: 'compact the native history' }],
          tools: [
            {
              name: 'read',
              description: 'Read',
              inputSchema: { type: 'object', properties: {}, additionalProperties: false }
            }
          ],
          toolChoice: 'none'
        },
        new AbortController().signal
      )
    );
  });
  it('uses a freeform custom apply_patch tool and normalizes its raw input', async () => {
    const patch = '*** Begin Patch\n*** Add File: added.txt\n+added\n*** End Patch';
    const baseUrl = await sseServer(
      [
        { type: 'response.created', response: { id: 'resp_patch' } },
        {
          type: 'response.output_item.added',
          item: {
            id: 'custom_patch_1',
            type: 'custom_tool_call',
            call_id: 'call_patch_1',
            name: 'apply_patch'
          }
        },
        {
          type: 'response.custom_tool_call_input.delta',
          item_id: 'custom_patch_1',
          delta: patch.slice(0, 24)
        },
        {
          type: 'response.custom_tool_call_input.done',
          item_id: 'custom_patch_1',
          input: patch
        },
        {
          type: 'response.output_item.done',
          item: {
            id: 'custom_patch_1',
            type: 'custom_tool_call',
            call_id: 'call_patch_1',
            name: 'apply_patch',
            input: patch
          }
        },
        { type: 'response.completed', response: { usage: {} } }
      ],
      (body) => {
        expect(body.tools).toContainEqual({
          type: 'custom',
          name: 'apply_patch',
          description: 'Apply patch'
        });
        expect(body.tools).not.toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: 'apply_patch', type: 'function' })
          ])
        );
      }
    );
    const events = await collect(
      new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', baseUrl)).start(
        {
          system: 'system',
          messages: [{ role: 'user', content: 'edit' }],
          tools: [
            {
              name: 'apply_patch',
              description: 'Apply patch',
              inputSchema: {
                type: 'object',
                properties: { input: { type: 'string' } },
                required: ['input'],
                additionalProperties: false
              },
              inputMode: 'freeform'
            }
          ]
        },
        new AbortController().signal
      )
    );
    expect(events).toContainEqual({
      type: 'client_tool.call',
      callId: 'call_patch_1',
      name: 'apply_patch',
      arguments: patch,
      inputMode: 'freeform'
    });
  });
  it('replays custom apply_patch calls and outputs with their native item types', async () => {
    const patchItem = {
      id: 'custom_patch_2',
      type: 'custom_tool_call',
      call_id: 'call_patch_2',
      name: 'apply_patch',
      input: '*** Begin Patch\n*** End Patch'
    };
    const baseUrl = await sseServer(
      [
        { type: 'response.created', response: { id: 'resp_patch_replay' } },
        { type: 'response.completed', response: { usage: {} } }
      ],
      (body) => {
        expect(body.input).toEqual([
          { role: 'developer', content: [{ type: 'input_text', text: 'system' }] },
          patchItem,
          {
            type: 'custom_tool_call_output',
            call_id: 'call_patch_2',
            output: '{"files":[]}'
          }
        ]);
      }
    );
    await collect(
      new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', baseUrl)).start(
        {
          system: 'system',
          messages: [
            {
              role: 'provider',
              provider: 'OPENAI_RESPONSES',
              item: patchItem,
              content: ''
            },
            {
              role: 'tool_call',
              callId: 'call_patch_2',
              name: 'apply_patch',
              arguments: patchItem.input,
              inputMode: 'freeform',
              content: ''
            },
            { role: 'tool', callId: 'call_patch_2', content: '{"files":[]}' }
          ],
          tools: []
        },
        new AbortController().signal
      )
    );
  });
  it('preserves Responses output items for stateless encrypted-history replay', async () => {
    const reasoning = {
      type: 'reasoning',
      id: 'reasoning_1',
      encrypted_content: 'opaque-value',
      summary: []
    };
    const baseUrl = await sseServer(
      [
        { type: 'response.created', response: { id: 'resp_items' } },
        { type: 'response.output_item.done', item: reasoning },
        { type: 'response.completed', response: { usage: {} } }
      ],
      (body) => {
        expect(body.input).toEqual([
          {
            role: 'developer',
            content: [{ type: 'input_text', text: 'system' }]
          },
          reasoning,
          { role: 'user', content: 'continue' }
        ]);
      }
    );
    const events = await collect(
      new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', baseUrl)).start(
        {
          system: 'system',
          messages: [
            {
              role: 'provider',
              provider: 'OPENAI_RESPONSES',
              content: '',
              item: reasoning
            },
            { role: 'user', content: 'continue' }
          ],
          tools: []
        },
        new AbortController().signal
      )
    );
    expect(events).toContainEqual({
      type: 'response.item',
      provider: 'OPENAI_RESPONSES',
      item: reasoning
    });
  });
  it('omits stateless reasoning history that has no encrypted state', async () => {
    const reasoning = { type: 'reasoning', id: 'reasoning_without_state', summary: [] };
    const baseUrl = await sseServer(
      [{ type: 'response.completed', response: { usage: {} } }],
      (body) => {
        expect(body).toMatchObject({ store: false });
        const input = body.input as Array<{ role?: string; content?: unknown }>;
        expect(input[0]).toEqual({
          role: 'developer',
          content: [{ type: 'input_text', text: 'system' }]
        });
        expect(input.filter((item) => item.role === 'user')).toEqual([
          { role: 'user', content: 'continue' }
        ]);
        expect(input).not.toContainEqual(reasoning);
      }
    );
    await collect(
      new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', baseUrl)).start(
        {
          system: 'system',
          messages: [
            {
              role: 'provider',
              provider: 'OPENAI_RESPONSES',
              content: '',
              item: reasoning
            },
            { role: 'user', content: 'continue' }
          ],
          tools: []
        },
        new AbortController().signal
      )
    );
  });
  it('sends full local history over Responses HTTP', async () => {
    const bodies: Record<string, unknown>[] = [];
    const server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        bodies.push(JSON.parse(body) as Record<string, unknown>);
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(
          'data: {"type":"response.created","response":{"id":"resp_new"}}\n\n' +
            'data: {"type":"response.completed","response":{"usage":{}}}\n\n'
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('server unavailable');
    const config = configuration('OPENAI_RESPONSES', `http://127.0.0.1:${address.port}`);
    config.responsesPreviousResponseId = true;

    await collect(
      new OpenAiResponsesAdapter(config).start(
        {
          system: 'system',
          messages: [
            { role: 'user', content: 'first' },
            { role: 'assistant', content: 'answer' },
            { role: 'user', content: 'next' }
          ],
          tools: []
        },
        new AbortController().signal
      )
    );

    expect(bodies).toEqual([
      expect.objectContaining({
        store: true,
        input: [
          {
            role: 'developer',
            content: [{ type: 'input_text', text: 'system' }]
          },
          { role: 'user', content: 'first' },
          { role: 'assistant', content: 'answer' },
          { role: 'user', content: 'next' }
        ]
      })
    ]);
    expect(bodies[0]).not.toHaveProperty('previous_response_id');
  });
  it('normalizes Anthropic content blocks and pause_turn', async () => {
    const baseUrl = await sseServer(
      [
        {
          type: 'message_start',
          message: {
            id: 'msg_1',
            usage: {
              input_tokens: 8,
              cache_read_input_tokens: 5,
              cache_creation_input_tokens: 2
            }
          }
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'tool_1', name: 'run_command', input: {} }
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"action":"poll"}' }
        },
        { type: 'content_block_stop', index: 1 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'pause_turn' },
          usage: {
            input_tokens: 3,
            cache_read_input_tokens: 11,
            cache_creation_input_tokens: 1,
            output_tokens: 4
          }
        },
        { type: 'message_stop' }
      ],
      (body, headers) => {
        expect(headers['x-api-key']).toBe('test-key');
        expect(headers['anthropic-version']).toBe('2023-06-01');
        expect(headers['user-agent']).toMatch(/^MyAgentRoam\/.+ \(.+; .+\)$/);
        expect(body).toMatchObject({ model: 'coding', stream: true });
        expect(JSON.stringify(body)).toContain('aW1hZ2U=');
        expect(JSON.stringify(body)).not.toContain('web_fetch_');
      }
    );
    const events = await collect(
      new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
        {
          system: 'system',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          images: [{ mimeType: 'image/png', dataBase64: 'aW1hZ2U=' }]
        },
        new AbortController().signal
      )
    );
    expect(events).toEqual(
      expect.arrayContaining([
        { type: 'response.started', responseId: 'msg_1' },
        { type: 'text.delta', itemId: 'msg_1:content-0', phase: 'commentary', delta: 'done' },
        {
          type: 'text.completed',
          itemId: 'msg_1:content-0',
          phase: 'commentary',
          text: 'done'
        },
        {
          type: 'client_tool.call',
          callId: 'tool_1',
          name: 'run_command',
          arguments: { action: 'poll' }
        },
        {
          type: 'usage',
          final: false,
          usage: {
            inputTokens: 8,
            contextInputTokens: 15,
            totalInputTokens: 15,
            cacheReadTokens: 5,
            cacheWriteTokens: 2
          }
        },
        {
          type: 'usage',
          final: true,
          usage: {
            inputTokens: 3,
            contextInputTokens: 15,
            totalInputTokens: 15,
            outputTokens: 4,
            cacheReadTokens: 11,
            cacheWriteTokens: 1
          }
        },
        expect.objectContaining({ type: 'completed', reason: 'pause' })
      ])
    );
    expect(events.findIndex((event) => event.type === 'text.completed')).toBeLessThan(
      events.findIndex((event) => event.type === 'client_tool.call')
    );
  });
  it('preserves Anthropic message_start input usage when message_delta reports zeros', async () => {
    const baseUrl = await sseServer(
      [
        {
          type: 'message_start',
          message: {
            id: 'msg_zero_delta_usage',
            usage: {
              input_tokens: 12,
              cache_read_input_tokens: 8,
              cache_creation_input_tokens: 2
            }
          }
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: {
            input_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 5
          }
        },
        { type: 'message_stop' }
      ],
      () => undefined
    );

    const events = await collect(
      new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
        { system: 'system', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        new AbortController().signal
      )
    );

    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: 'usage',
          final: true,
          usage: {
            inputTokens: 12,
            contextInputTokens: 22,
            totalInputTokens: 22,
            outputTokens: 5,
            cacheReadTokens: 8,
            cacheWriteTokens: 2
          }
        }
      ])
    );
  });
  it.each([
    {
      label: 'fresh input without cache fields',
      delta: { input_tokens: 130_000 },
      expected: { inputTokens: 130_000, cacheReadTokens: 120_000, cacheWriteTokens: 3_000 }
    },
    {
      label: 'null cache fields',
      delta: {
        input_tokens: 130_000,
        cache_read_input_tokens: null,
        cache_creation_input_tokens: null
      },
      expected: { inputTokens: 130_000, cacheReadTokens: 120_000, cacheWriteTokens: 3_000 }
    },
    {
      label: 'output-only usage',
      delta: {},
      expected: { inputTokens: 130_000, cacheReadTokens: 120_000, cacheWriteTokens: 3_000 }
    },
    {
      label: 'negative fresh input',
      delta: { input_tokens: -10 },
      expected: { inputTokens: 130_000, cacheReadTokens: 120_000, cacheWriteTokens: 3_000 }
    },
    {
      label: 'fractional cache-read input',
      delta: { cache_read_input_tokens: 0.5 },
      expected: { inputTokens: 130_000, cacheReadTokens: 120_000, cacheWriteTokens: 3_000 }
    },
    {
      label: 'unsafe fresh input',
      delta: { input_tokens: Number.MAX_SAFE_INTEGER + 1 },
      expected: { inputTokens: 130_000, cacheReadTokens: 120_000, cacheWriteTokens: 3_000 }
    },
    {
      label: 'nonnumeric cache-write input',
      delta: { cache_creation_input_tokens: '0' },
      expected: { inputTokens: 130_000, cacheReadTokens: 120_000, cacheWriteTokens: 3_000 }
    },
    {
      label: 'invalid fresh input with a valid cache-read update',
      delta: { input_tokens: -10, cache_read_input_tokens: 0 },
      expected: { inputTokens: 130_000, cacheReadTokens: 0, cacheWriteTokens: 3_000 }
    },
    {
      label: 'cache-read input without fresh or cache-write fields',
      delta: { cache_read_input_tokens: 80_000 },
      expected: { inputTokens: 130_000, cacheReadTokens: 80_000, cacheWriteTokens: 3_000 }
    },
    {
      label: 'cache-write input without fresh or cache-read fields',
      delta: { cache_creation_input_tokens: 9_000 },
      expected: { inputTokens: 130_000, cacheReadTokens: 120_000, cacheWriteTokens: 9_000 }
    },
    {
      label: 'explicit zero fresh input',
      delta: { input_tokens: 0 },
      expected: { inputTokens: 0, cacheReadTokens: 120_000, cacheWriteTokens: 3_000 }
    },
    {
      label: 'explicit zero cache-read input',
      delta: { cache_read_input_tokens: 0 },
      expected: { inputTokens: 130_000, cacheReadTokens: 0, cacheWriteTokens: 3_000 }
    },
    {
      label: 'explicit zero cache-write input',
      delta: { cache_creation_input_tokens: 0 },
      expected: { inputTokens: 130_000, cacheReadTokens: 120_000, cacheWriteTokens: 0 }
    },
    {
      label: 'complete final fresh/cache split',
      delta: {
        input_tokens: 90_000,
        cache_read_input_tokens: 110_000,
        cache_creation_input_tokens: 2_000
      },
      expected: { inputTokens: 90_000, cacheReadTokens: 110_000, cacheWriteTokens: 2_000 }
    }
  ])('merges Anthropic input usage field updates: $label', async ({ delta, expected }) => {
    const baseUrl = await sseServer(
      [
        {
          type: 'message_start',
          message: {
            id: 'msg_partial_usage',
            usage: {
              input_tokens: 130_000,
              cache_read_input_tokens: 120_000,
              cache_creation_input_tokens: 3_000
            }
          }
        },
        { type: 'message_delta', delta: {}, usage: { ...delta, output_tokens: 3 } },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { ...delta, output_tokens: 5 }
        },
        { type: 'message_stop' }
      ],
      () => undefined
    );
    const events = await collect(
      new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
        { system: 'system', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        new AbortController().signal
      )
    );
    const usages = events.filter((event) => event.type === 'usage').map((event) => event.usage);
    const contextInputTokens =
      expected.inputTokens + expected.cacheReadTokens + expected.cacheWriteTokens;
    expect(usages).toEqual([
      {
        inputTokens: 130_000,
        contextInputTokens: 253_000,
        totalInputTokens: 253_000,
        cacheReadTokens: 120_000,
        cacheWriteTokens: 3_000
      },
      { ...expected, contextInputTokens, totalInputTokens: contextInputTokens, outputTokens: 3 },
      { ...expected, contextInputTokens, totalInputTokens: contextInputTokens, outputTokens: 5 }
    ]);
  });
  it('keeps malformed Anthropic input usage unknown when no valid count was reported', async () => {
    const baseUrl = await sseServer(
      [
        {
          type: 'message_start',
          message: {
            id: 'msg_invalid_usage',
            usage: {
              input_tokens: -1,
              cache_read_input_tokens: 0.5,
              cache_creation_input_tokens: Number.MAX_SAFE_INTEGER + 1
            }
          }
        },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 5 }
        },
        { type: 'message_stop' }
      ],
      () => undefined
    );
    const events = await collect(
      new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
        { system: 'system', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        new AbortController().signal
      )
    );
    const usages = events.filter((event) => event.type === 'usage').map((event) => event.usage);
    expect(usages).toHaveLength(2);
    for (const usage of usages) {
      expect(usage.inputTokens).toBeUndefined();
      expect(usage.contextInputTokens).toBeUndefined();
      expect(usage.cacheReadTokens).toBeUndefined();
      expect(usage.cacheWriteTokens).toBeUndefined();
    }
    expect(usages.at(-1)?.outputTokens).toBe(5);
  });
  it('maps Anthropic max_tokens to commentary and an output-limit stop', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'message_start', message: { id: 'msg_max_tokens', usage: {} } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'partial response' }
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: {} },
        { type: 'message_stop' }
      ],
      () => undefined
    );

    const events = await collect(
      new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
        { system: 'system', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        new AbortController().signal
      )
    );

    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: 'text.completed',
          itemId: 'msg_max_tokens:content-0',
          phase: 'commentary',
          text: 'partial response'
        },
        { type: 'completed', reason: 'max_output' }
      ])
    );
  });
  it('preserves malformed Responses function calls for model-visible recovery', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'response.created', response: { id: 'resp_invalid_tool' } },
        {
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            id: 'fc_invalid',
            call_id: 'call_invalid',
            name: 'read',
            arguments: '{"reads":['
          }
        },
        { type: 'response.completed', response: { id: 'resp_invalid_tool', usage: {} } }
      ],
      () => undefined
    );

    const events = await collect(
      new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', baseUrl)).start(
        { system: 'system', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        new AbortController().signal
      )
    );

    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: 'client_tool.call',
          callId: 'call_invalid',
          name: 'read',
          arguments: {},
          argumentError: 'Function arguments are invalid JSON.'
        },
        { type: 'completed', reason: 'completed' }
      ])
    );
  });
  it('preserves malformed Anthropic tool calls for model-visible recovery', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'message_start', message: { id: 'msg_invalid_tool', usage: {} } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'tool_invalid', name: 'read', input: {} }
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"reads":[' }
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: {} },
        { type: 'message_stop' }
      ],
      () => undefined
    );

    const events = await collect(
      new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
        { system: 'system', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        new AbortController().signal
      )
    );

    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: 'client_tool.call',
          callId: 'tool_invalid',
          name: 'read',
          arguments: {},
          argumentError: 'Tool arguments are invalid JSON.'
        },
        { type: 'completed', reason: 'tool_use' }
      ])
    );
  });
  it('uses the Anthropic response ID for text items and finalizes terminal text as the answer', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'message_start', message: { id: 'msg_final', usage: {} } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: 'prefix ' }
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'answer' }
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
        { type: 'message_stop' }
      ],
      () => undefined
    );
    const events = await collect(
      new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
        { system: 'system', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        new AbortController().signal
      )
    );

    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: 'text.delta',
          itemId: 'msg_final:content-0',
          phase: 'commentary',
          delta: 'prefix '
        },
        {
          type: 'text.delta',
          itemId: 'msg_final:content-0',
          phase: 'commentary',
          delta: 'answer'
        },
        {
          type: 'text.completed',
          itemId: 'msg_final:content-0',
          phase: 'final_answer',
          text: 'prefix answer'
        }
      ])
    );
  });
  it('declares Anthropic prompt caching for every Messages request', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'message_start', message: { id: 'cached', usage: {} } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
        { type: 'message_stop' }
      ],
      (body) => {
        expect(body.system).toEqual([
          { type: 'text', text: 'stable system', cache_control: { type: 'ephemeral' } }
        ]);
        expect(body.messages).toEqual([
          {
            role: 'user',
            content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }]
          }
        ]);
      }
    );
    const config = configuration('ANTHROPIC_MESSAGES', baseUrl);
    config.hostedWebSearch = false;
    await collect(
      new AnthropicMessagesAdapter(config).start(
        { system: 'stable system', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        new AbortController().signal
      )
    );
  });
  it('moves Anthropic cache breakpoints to the latest complete tool exchange', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'message_start', message: { id: 'cached-tools', usage: {} } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
        { type: 'message_stop' }
      ],
      (body) => {
        expect(body.messages).toEqual([
          { role: 'user', content: 'inspect' },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'call-1',
                name: 'read',
                input: { path: 'a' },
                cache_control: { type: 'ephemeral' }
              }
            ]
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call-1',
                content: 'content',
                cache_control: { type: 'ephemeral' }
              }
            ]
          }
        ]);
      }
    );
    const config = configuration('ANTHROPIC_MESSAGES', baseUrl);
    config.hostedWebSearch = false;
    await collect(
      new AnthropicMessagesAdapter(config).start(
        {
          system: 'stable system',
          messages: [
            { role: 'user', content: 'inspect' },
            { role: 'tool_call', callId: 'call-1', name: 'read', arguments: { path: 'a' } },
            { role: 'tool', callId: 'call-1', content: 'content' }
          ],
          tools: []
        },
        new AbortController().signal
      )
    );
  });
  it('maps Anthropic tool calls and results back into the next request', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'message_start', message: { id: 'msg_2', usage: {} } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
        { type: 'message_stop' }
      ],
      (body) => {
        expect(body).toMatchObject({
          messages: [
            { role: 'user', content: 'change it' },
            {
              role: 'assistant',
              content: [
                { type: 'text', text: 'I will read it.' },
                { type: 'tool_use', id: 'call-1', name: 'read', input: { path: 'a' } }
              ]
            },
            {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'call-1', content: '1\tvalue' }]
            }
          ]
        });
      }
    );
    await collect(
      new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
        {
          system: 'system',
          messages: [
            { role: 'user', content: 'change it' },
            { role: 'assistant', content: 'I will read it.' },
            {
              role: 'tool_call',
              content: '',
              callId: 'call-1',
              name: 'read',
              arguments: { path: 'a' }
            },
            { role: 'tool', content: '1\tvalue', callId: 'call-1' }
          ],
          tools: []
        },
        new AbortController().signal
      )
    );
  });
  it('groups an Anthropic parallel tool batch by protocol role', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'message_start', message: { id: 'msg_parallel', usage: {} } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
        { type: 'message_stop' }
      ],
      (body) => {
        expect(body.messages).toEqual([
          { role: 'user', content: 'read both' },
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'call-a', name: 'read', input: { path: 'a' } },
              {
                type: 'tool_use',
                id: 'call-b',
                name: 'read',
                input: { path: 'b' },
                cache_control: { type: 'ephemeral' }
              }
            ]
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'call-a', content: 'a' },
              {
                type: 'tool_result',
                tool_use_id: 'call-b',
                content: 'b',
                cache_control: { type: 'ephemeral' }
              }
            ]
          }
        ]);
      }
    );
    await collect(
      new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
        {
          system: 'system',
          messages: [
            { role: 'user', content: 'read both' },
            {
              role: 'tool_call',
              content: '',
              callId: 'call-a',
              name: 'read',
              arguments: { path: 'a' }
            },
            {
              role: 'tool_call',
              content: '',
              callId: 'call-b',
              name: 'read',
              arguments: { path: 'b' }
            },
            { role: 'tool', content: 'a', callId: 'call-a' },
            { role: 'tool', content: 'b', callId: 'call-b' }
          ],
          tools: []
        },
        new AbortController().signal
      )
    );
  });
  it('drops Responses-only provider context when switching to Anthropic', async () => {
    const baseUrl = await sseServer(
      [
        { type: 'message_start', message: { id: 'msg_switched', usage: {} } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
        { type: 'message_stop' }
      ],
      (body) => {
        expect(body.messages).toEqual([
          { role: 'user', content: 'first' },
          {
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: 'first answer',
                cache_control: { type: 'ephemeral' }
              }
            ]
          },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'continue with Anthropic',
                cache_control: { type: 'ephemeral' }
              }
            ]
          }
        ]);
      }
    );
    await collect(
      new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
        {
          system: 'system',
          messages: [
            { role: 'user', content: 'first' },
            {
              role: 'provider',
              provider: 'OPENAI_RESPONSES',
              providerModelId: 'responses-a',
              content: '',
              item: { type: 'reasoning', id: 'reasoning-a', encrypted_content: 'opaque' }
            },
            { role: 'assistant', content: 'first answer' },
            { role: 'user', content: 'continue with Anthropic' }
          ],
          tools: []
        },
        new AbortController().signal
      )
    );
  });
  it('keeps only provider context owned by the selected Responses model', async () => {
    const own = { type: 'reasoning', id: 'own', encrypted_content: 'own-opaque', summary: [] };
    const foreign = {
      type: 'reasoning',
      id: 'foreign',
      encrypted_content: 'foreign-opaque',
      summary: []
    };
    const baseUrl = await sseServer(
      [
        { type: 'response.created', response: { id: 'resp_switched' } },
        { type: 'response.completed', response: { usage: {} } }
      ],
      (body) => {
        expect(body.input).toEqual([
          {
            role: 'developer',
            content: [{ type: 'input_text', text: 'system' }]
          },
          own,
          { role: 'user', content: 'continue' }
        ]);
      }
    );
    const selected = { ...configuration('OPENAI_RESPONSES', baseUrl), id: 'responses-b' };
    await collect(
      new OpenAiResponsesAdapter(selected).start(
        {
          system: 'system',
          messages: [
            {
              role: 'provider',
              provider: 'OPENAI_RESPONSES',
              providerModelId: 'responses-a',
              content: '',
              item: foreign
            },
            {
              role: 'provider',
              provider: 'OPENAI_RESPONSES',
              providerModelId: 'responses-b',
              content: '',
              item: own
            },
            { role: 'user', content: 'continue' }
          ],
          tools: []
        },
        new AbortController().signal
      )
    );
  });
});
