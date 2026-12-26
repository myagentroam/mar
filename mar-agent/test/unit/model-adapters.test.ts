import { servers, sseServer, configuration, collect } from './support/model-adapters-fixture.js';
import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { AnthropicMessagesAdapter } from '../../src/model/anthropic-messages.js';
import { OpenAiResponsesAdapter } from '../../src/model/openai-responses.js';
import { type ModelEvent, type ModelRequest } from '../../src/model/contracts.js';
import { fetchModelResponse } from '../../src/model/http.js';
import { parseSse } from '../../src/model/sse.js';
async function errorServer(status: number, body: unknown) {
  const server = createServer((_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('server address unavailable');
  return `http://127.0.0.1:${address.port}`;
}
async function drain(source: AsyncIterable<unknown>) {
  for await (const value of source) {
    // Consume the stream until it completes or fails.
    void value;
  }
}

describe('model adapters', () => {
  it.each(['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const)(
    'stabilizes final nested tool schemas without sorting arrays in %s',
    async (protocol) => {
      const bodies: Array<{ tools: Array<Record<string, unknown>> }> = [];
      const baseUrl = await sseServer(
        protocol === 'OPENAI_RESPONSES'
          ? [{ type: 'response.completed', response: { id: 'r', usage: {} } }]
          : [
              { type: 'message_start', message: { id: 'm', usage: {} } },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
              { type: 'message_stop' }
            ],
        (body) => {
          bodies.push(body as (typeof bodies)[number]);
        }
      );
      const schemas = [
        {
          type: 'object',
          properties: {
            zeta: { type: 'string', enum: ['Z', 'A'] },
            alpha: { type: 'array', items: { type: 'object', additionalProperties: true } }
          },
          required: ['zeta', 'alpha'],
          additionalProperties: false
        },
        {
          additionalProperties: false,
          required: ['zeta', 'alpha'],
          properties: {
            alpha: { items: { additionalProperties: true, type: 'object' }, type: 'array' },
            zeta: { enum: ['Z', 'A'], type: 'string' }
          },
          type: 'object'
        }
      ];
      const original = JSON.stringify(schemas);
      const config = { ...configuration(protocol, baseUrl), hostedWebSearch: false };
      const adapter =
        protocol === 'OPENAI_RESPONSES'
          ? new OpenAiResponsesAdapter(config)
          : new AnthropicMessagesAdapter(config);
      try {
        for (const [index, inputSchema] of schemas.entries())
          await drain(
            adapter.start(
              {
                system: 'Stable.',
                messages: [{ role: 'user', content: 'Stable.' }],
                tools: [
                  {
                    name: 'lookup',
                    description: 'Stable.',
                    inputSchema,
                    ...(index ? { codeModeExposure: 'both' as const } : {})
                  }
                ]
              },
              new AbortController().signal
            )
          );
        expect(JSON.stringify(bodies[0]!.tools)).toBe(JSON.stringify(bodies[1]!.tools));
        expect(bodies[1]!.tools[0]).not.toHaveProperty('codeModeExposure');
        const schema = bodies[0]!.tools[0]![
          protocol === 'OPENAI_RESPONSES' ? 'parameters' : 'input_schema'
        ] as {
          properties: { zeta: { enum: string[] } };
          required: string[];
        };
        expect(schema.properties.zeta.enum).toEqual(['Z', 'A']);
        expect(schema.required).toEqual(['zeta', 'alpha']);
        expect(JSON.stringify(schemas)).toBe(original);
      } finally {
        await adapter.close?.();
      }
    }
  );
  it('lowers per-request output limits in both protocols without exceeding configuration', async () => {
    for (const protocol of ['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const) {
      for (const outputLimit of [17, 5000]) {
        const baseUrl = await sseServer(
          protocol === 'OPENAI_RESPONSES'
            ? [{ type: 'response.completed', response: { id: 'r', usage: {} } }]
            : [
                { type: 'message_start', message: { id: 'm', usage: {} } },
                { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
                { type: 'message_stop' }
              ],
          (body) =>
            expect(body).toMatchObject(
              protocol === 'OPENAI_RESPONSES'
                ? { max_output_tokens: Math.min(outputLimit, 4096) }
                : { max_tokens: Math.min(outputLimit, 4096) }
            )
        );
        const config = configuration(protocol, baseUrl);
        const adapter =
          protocol === 'OPENAI_RESPONSES'
            ? new OpenAiResponsesAdapter(config)
            : new AnthropicMessagesAdapter(config);
        try {
          const events = await collect(
            adapter.start(
              {
                system: '',
                messages: [{ role: 'user', content: 'limit' }],
                tools: [],
                outputLimit
              },
              new AbortController().signal
            )
          );
          expect(events).toContainEqual({ type: 'completed', reason: 'completed' });
        } finally {
          await adapter.close?.();
        }
      }
    }
  });
  it('bounds model connection wait with a retryable timeout error', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const guard = setTimeout(() => reject(new Error('connection timeout guard')), 50);
          const requestSignal = init?.signal as AbortSignal;
          requestSignal.addEventListener(
            'abort',
            () => {
              clearTimeout(guard);
              reject(requestSignal.reason);
            },
            { once: true }
          );
        })
    );

    await expect(
      fetchModelResponse(
        'https://example.test/v1/responses',
        { method: 'POST' },
        new AbortController().signal,
        1,
        10
      )
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_MODEL_TIMEOUT',
      details: { reason: 'MODEL_CONNECTION_TIMEOUT' },
      retryable: true
    });
  });
  it('forwards caller cancellation while waiting for a model connection', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const requestSignal = init?.signal as AbortSignal;
          requestSignal.addEventListener('abort', () => reject(requestSignal.reason), {
            once: true
          });
        })
    );
    const controller = new AbortController();
    const reason = new Error('caller cancelled connection wait');
    const pending = fetchModelResponse(
      'https://example.test/v1/responses',
      { method: 'POST' },
      controller.signal,
      1,
      1_000
    );

    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });
  it('bounds idle SSE reads with a retryable timeout error', async () => {
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          closeTimer = setTimeout(() => controller.close(), 50);
        },
        cancel() {
          if (closeTimer !== undefined) clearTimeout(closeTimer);
        }
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );

    await expect(
      drain(parseSse(response, new AbortController().signal, 1024, 10))
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_MODEL_TIMEOUT',
      details: { reason: 'MODEL_STREAM_IDLE_TIMEOUT' },
      retryable: true
    });
  });
  it('forwards caller cancellation while waiting for an SSE chunk', async () => {
    let cancelled = false;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        }
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );
    const controller = new AbortController();
    const reason = new Error('caller cancelled stream wait');
    const pending = drain(parseSse(response, controller.signal, 1024, 1_000));

    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(cancelled).toBe(true);
  });
  it('bounds idle reads while decoding an HTTP error body', async () => {
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          closeTimer = setTimeout(() => controller.close(), 50);
        },
        cancel() {
          if (closeTimer !== undefined) clearTimeout(closeTimer);
        }
      }),
      { status: 403, headers: { 'content-type': 'application/json' } }
    );

    await expect(
      drain(parseSse(response, new AbortController().signal, 1024, 10))
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_MODEL_TIMEOUT',
      details: { reason: 'MODEL_STREAM_IDLE_TIMEOUT' },
      retryable: true
    });
  });
  it('forwards caller cancellation while reading an HTTP error body', async () => {
    let cancelled = false;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          closeTimer = setTimeout(() => controller.close(), 50);
        },
        cancel() {
          cancelled = true;
          if (closeTimer !== undefined) clearTimeout(closeTimer);
        }
      }),
      { status: 403, headers: { 'content-type': 'application/json' } }
    );
    const controller = new AbortController();
    const reason = new Error('caller cancelled error body read');
    const pending = drain(parseSse(response, controller.signal, 1024, 1_000));

    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(cancelled).toBe(true);
  });
  it('bounds HTTP error bodies by the response byte limit', async () => {
    const response = new Response('x'.repeat(2_048), {
      status: 403,
      headers: { 'content-type': 'text/plain' }
    });

    await expect(
      drain(parseSse(response, new AbortController().signal, 1_024, 1_000))
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_MODEL_PROTOCOL_ERROR',
      message: 'MAR_AGENT_MODEL_PROTOCOL_ERROR: Model response exceeded the size limit.'
    });
  });
  it('forwards reasoning effort through Anthropic output_config', async () => {
    const baseUrl = await sseServer(
      [
        {
          type: 'message_start',
          message: { id: 'msg_effort', usage: { input_tokens: 1 } }
        },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 1 }
        },
        { type: 'message_stop' }
      ],
      (body) => {
        expect(body).toMatchObject({ output_config: { effort: 'high' }, tools: [] });
      }
    );

    await collect(
      new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
        {
          system: 'system',
          messages: [{ role: 'user', content: 'continue' }],
          tools: [
            {
              name: 'read',
              description: 'Read',
              inputSchema: { type: 'object', properties: {}, additionalProperties: false }
            }
          ],
          reasoningEffort: 'high',
          allowTools: false
        },
        new AbortController().signal
      )
    );
  });
  it('preserves the Anthropic tool catalog while prohibiting all tool calls', async () => {
    const baseUrl = await sseServer(
      [
        {
          type: 'message_start',
          message: { id: 'msg_no_tools', usage: { input_tokens: 1 } }
        },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 1 }
        },
        { type: 'message_stop' }
      ],
      (body) => {
        expect(body).toMatchObject({
          tools: [expect.objectContaining({ name: 'read' })],
          tool_choice: { type: 'none' }
        });
      }
    );

    await collect(
      new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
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
  it.each([
    [true, undefined],
    [true, 'auto'],
    [false, undefined]
  ] as const)(
    'keeps Anthropic native Compact wire options equal to the warm request (tools=%s, choice=%s)',
    async (hasTools, toolChoice) => {
      const bodies: Record<string, unknown>[] = [];
      const baseUrl = await sseServer(
        [
          { type: 'message_start', message: { id: 'msg_compact', usage: {} } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
          { type: 'message_stop' }
        ],
        (body) => bodies.push(body as Record<string, unknown>)
      );
      const adapter = new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl));
      const signal = new AbortController().signal;
      const request: ModelRequest = {
        system: 'stable system',
        messages: [{ role: 'user', content: 'warm prefix' }],
        tools: hasTools
          ? [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }]
          : [],
        ...(toolChoice === undefined ? {} : { toolChoice })
      };
      await drain(adapter.start(request, signal));
      await drain(
        adapter.start(
          {
            ...request,
            messages: [
              ...request.messages,
              { role: 'assistant', content: 'reply' },
              {
                role: 'user',
                contextKind: 'compact_control',
                content: 'Summarize. Do not call tools.'
              }
            ],
            toolChoice: 'none',
            preserveToolChoiceForCache: true
          },
          signal
        )
      );
      expect(bodies).toHaveLength(2);
      const { messages: _warm, ...warmParameters } = bodies[0]!;
      const { messages: _compact, ...compactParameters } = bodies[1]!;
      expect(compactParameters).toEqual(warmParameters);
      expect(compactParameters).not.toHaveProperty('tool_choice');
    }
  );
  it.each([
    ['tool_use', true],
    ['tool_use', false],
    ['server_tool_use', true],
    ['mcp_tool_use', true]
  ] as const)(
    'rejects a %s block before projecting a tool event (cache-first=%s)',
    async (type, cacheFirst) => {
      const bodies: unknown[] = [];
      const baseUrl = await sseServer(
        [
          { type: 'message_start', message: { id: 'msg_compact', usage: {} } },
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type, id: 'unexpected', name: 'read', input: {} }
          },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: {} },
          { type: 'message_stop' }
        ],
        (body) => bodies.push(body)
      );
      const observed: ModelEvent[] = [];
      const adapter = new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl));
      const consume = async () => {
        for await (const event of adapter.start(
          {
            system: 'stable system',
            messages: [{ role: 'user', contextKind: 'compact_control', content: 'Summarize.' }],
            tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }],
            toolChoice: 'none',
            preserveToolChoiceForCache: cacheFirst
          },
          new AbortController().signal
        ))
          observed.push(event);
      };
      await expect(consume()).rejects.toMatchObject({
        code: 'MAR_AGENT_MODEL_PROTOCOL_ERROR',
        retryable: false
      });
      expect(bodies).toHaveLength(1);
      expect(observed).toEqual([]);
    }
  );
  it('uses the model default when direct adapter requests omit or blank reasoning effort', async () => {
    const anthropicBaseUrl = await sseServer(
      [
        {
          type: 'message_start',
          message: { id: 'msg_default_effort', usage: { input_tokens: 1 } }
        },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 1 }
        },
        { type: 'message_stop' }
      ],
      (body) => {
        expect(body).toMatchObject({ output_config: { effort: 'high' } });
      }
    );
    await collect(
      new AnthropicMessagesAdapter({
        ...configuration('ANTHROPIC_MESSAGES', anthropicBaseUrl),
        defaultReasoningEffort: 'high'
      }).start(
        {
          system: 'system',
          messages: [{ role: 'user', content: 'continue' }],
          tools: [],
          reasoningEffort: '   ' as never
        },
        new AbortController().signal
      )
    );

    const responsesBaseUrl = await sseServer(
      [
        { type: 'response.created', response: { id: 'resp_default_effort' } },
        {
          type: 'response.completed',
          response: {
            usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: {} }
          }
        }
      ],
      (body) => {
        expect(body).toMatchObject({
          reasoning: { effort: 'high', summary: 'auto' },
          text: { verbosity: 'low' }
        });
      }
    );
    await collect(
      new OpenAiResponsesAdapter({
        ...configuration('OPENAI_RESPONSES', responsesBaseUrl),
        defaultReasoningEffort: 'high'
      }).start(
        {
          system: 'system',
          messages: [{ role: 'user', content: 'continue' }],
          tools: []
        },
        new AbortController().signal
      )
    );
  });
  it('follows an Anthropic-compatible redirect before reading the event stream', async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests++;
      if (request.url === '/v1/messages') {
        request.resume();
        request.on('end', () => {
          response.writeHead(307, { location: '/redirected/messages' });
          response.end();
        });
        return;
      }
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        expect(request.url).toBe('/redirected/messages');
        expect(request.headers['x-api-key']).toBe('test-key');
        expect(JSON.parse(body)).toMatchObject({ model: 'coding', stream: true });
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(
          [
            {
              type: 'message_start',
              message: { id: 'msg_redirect', usage: { input_tokens: 1 } }
            },
            {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { output_tokens: 1 }
            },
            { type: 'message_stop' }
          ]
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join('')
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('server unavailable');

    await expect(
      collect(
        new AnthropicMessagesAdapter(
          configuration('ANTHROPIC_MESSAGES', `http://127.0.0.1:${address.port}`)
        ).start(
          { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
          new AbortController().signal
        )
      )
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'response.started', responseId: 'msg_redirect' }),
        expect.objectContaining({ type: 'completed', reason: 'completed' })
      ])
    );
    expect(requests).toBe(2);
  });
  it('forwards structured upstream error codes and messages without classifying them', async () => {
    const baseUrl = await errorServer(403, {
      error: {
        code: 'insufficient_user_quota',
        message: 'subscription quota insufficient, need=431775',
        type: 'new_api_error'
      }
    });
    await expect(
      collect(
        new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', baseUrl)).start(
          { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
          new AbortController().signal
        )
      )
    ).rejects.toMatchObject({
      code: 'insufficient_user_quota',
      message: 'insufficient_user_quota: subscription quota insufficient, need=431775'
    });
  });
  it.each([408, 504])(
    'classifies an unstructured HTTP %s response as a model timeout after retries',
    async (status) => {
      let requests = 0;
      const server = createServer((_request, response) => {
        requests++;
        response.writeHead(status, { 'content-type': 'text/plain', 'retry-after': '0' });
        response.end('gateway timeout');
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('server unavailable');

      await expect(
        collect(
          new OpenAiResponsesAdapter(
            configuration('OPENAI_RESPONSES', `http://127.0.0.1:${address.port}`)
          ).start(
            { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
            new AbortController().signal
          )
        )
      ).rejects.toMatchObject({
        code: 'MAR_AGENT_MODEL_TIMEOUT',
        message: `MAR_AGENT_MODEL_TIMEOUT: Model endpoint returned HTTP ${status}.`,
        retryable: true
      });
      expect(requests).toBe(5);
    }
  );
  it('preserves the K3-compatible HTTP context error type when code is absent', async () => {
    const baseUrl = await errorServer(401, {
      error: {
        type: '<nil>',
        message: 'k3-256k supports only 256K context. (request id: test)'
      },
      type: 'error'
    });
    await expect(
      collect(
        new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
          { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
          new AbortController().signal
        )
      )
    ).rejects.toMatchObject({
      code: '<nil>',
      message: '<nil>: k3-256k supports only 256K context. (request id: test)'
    });
  });
  it('preserves bounded structured errors from an Anthropic SSE error event', async () => {
    const baseUrl = await sseServer(
      [
        {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'prompt is too long for the context window'
          }
        }
      ],
      () => undefined
    );
    await expect(
      collect(
        new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
          { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
          new AbortController().signal
        )
      )
    ).rejects.toMatchObject({
      code: 'invalid_request_error',
      message: 'invalid_request_error: prompt is too long for the context window'
    });
  });
  it.each([
    {
      type: 'error',
      code: 'context_length_exceeded',
      message: 'Input exceeds the context window.'
    },
    {
      type: 'response.failed',
      response: {
        error: {
          code: 'context_length_exceeded',
          message: 'Input exceeds the context window.'
        }
      }
    }
  ])('preserves structured Responses stream errors for $type', async (event) => {
    const baseUrl = await sseServer([event], () => undefined);
    await expect(
      collect(
        new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', baseUrl)).start(
          { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
          new AbortController().signal
        )
      )
    ).rejects.toMatchObject({
      code: 'context_length_exceeded',
      message: 'context_length_exceeded: Input exceeds the context window.'
    });
  });
  it('retains nonempty system text when explicit system blocks are empty', async () => {
    let wire: unknown;
    const baseUrl = await sseServer(
      [{ type: 'response.completed', response: { usage: {} } }],
      (body) => {
        wire = body;
      }
    );
    await collect(
      new OpenAiResponsesAdapter(configuration('OPENAI_RESPONSES', baseUrl)).start(
        {
          system: 'Keep this instruction.',
          systemBlocks: [],
          messages: [{ role: 'user', content: 'hello' }],
          tools: []
        },
        new AbortController().signal
      )
    );
    expect(wire).toMatchObject({
      input: [
        { role: 'developer', content: [{ type: 'input_text', text: 'Keep this instruction.' }] },
        { role: 'user', content: 'hello' }
      ]
    });
    expect(wire).not.toHaveProperty('instructions');
  });
  it.each([true, false, undefined])(
    'serializes tool error marker %s and edited observation text in Anthropic',
    async (isError) => {
      let wire: unknown;
      const baseUrl = await sseServer(
        [
          { type: 'message_start', message: { id: 'm', usage: {} } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
          { type: 'message_stop' }
        ],
        (body) => {
          wire = body;
        }
      );
      await collect(
        new AnthropicMessagesAdapter(configuration('ANTHROPIC_MESSAGES', baseUrl)).start(
          {
            system: '',
            tools: [],
            messages: [
              { role: 'user', content: 'run probe' },
              { role: 'tool_call', callId: 'call', name: 'probe', content: '', arguments: {} },
              {
                role: 'tool',
                callId: 'call',
                content: 'edited observation',
                textBlocks: [{ text: 'edited observation' }],
                observations: [
                  { type: 'value', id: 'original', format: 'text', value: 'original observation' }
                ],
                ...(isError === undefined ? {} : { isError })
              }
            ]
          },
          new AbortController().signal
        )
      );
      const result = (
        wire as {
          messages: { content: { type: string; content?: unknown; is_error?: boolean }[] }[];
        }
      ).messages
        .at(-1)!
        .content.find((block) => block.type === 'tool_result')!;
      expect(result.content).toEqual([{ type: 'text', text: 'edited observation' }]);
      if (isError === undefined) expect(result).not.toHaveProperty('is_error');
      else expect(result.is_error).toBe(isError);
      expect(JSON.stringify(wire)).not.toContain('original observation');
    }
  );
  it('sends transient image blocks in OpenAI and Anthropic tool results', async () => {
    const image = { mimeType: 'image/png', dataBase64: 'aW1hZ2U=' };
    for (const protocol of ['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const) {
      const baseUrl = await sseServer(
        protocol === 'OPENAI_RESPONSES'
          ? [{ type: 'response.completed', response: { usage: {} } }]
          : [
              { type: 'message_start', message: { id: 'm', usage: {} } },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
              { type: 'message_stop' }
            ],
        (body) => {
          const request = body as { input?: unknown[]; messages?: Array<{ content: unknown }> };
          if (protocol === 'OPENAI_RESPONSES')
            expect(request.input).toContainEqual({
              type: 'function_call_output',
              call_id: 'call_1',
              output: [
                { type: 'input_text', text: 'Viewed image.' },
                { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=' }
              ]
            });
          else
            expect(request.messages?.at(-1)?.content).toContainEqual({
              type: 'tool_result',
              tool_use_id: 'call_1',
              cache_control: { type: 'ephemeral' },
              content: [
                { type: 'text', text: 'Viewed image.' },
                {
                  type: 'image',
                  source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' }
                }
              ]
            });
        }
      );
      const adapter =
        protocol === 'OPENAI_RESPONSES'
          ? new OpenAiResponsesAdapter(configuration(protocol, baseUrl))
          : new AnthropicMessagesAdapter(configuration(protocol, baseUrl));
      await collect(
        adapter.start(
          {
            system: 'system',
            messages: [
              { role: 'user', content: 'view it' },
              { role: 'tool_call', callId: 'call_1', name: 'view_image', arguments: {} },
              { role: 'tool', callId: 'call_1', content: 'Viewed image.', images: [image] }
            ],
            tools: []
          },
          new AbortController().signal
        )
      );
    }
  });
  it('keeps restored images on their original user message in both protocols', async () => {
    const image = { mimeType: 'image/png', dataBase64: 'aW1hZ2U=' };
    for (const protocol of ['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const) {
      const baseUrl = await sseServer(
        protocol === 'OPENAI_RESPONSES'
          ? [{ type: 'response.completed', response: { usage: {} } }]
          : [
              { type: 'message_start', message: { id: 'm', usage: {} } },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
              { type: 'message_stop' }
            ],
        (body) => {
          if (protocol === 'OPENAI_RESPONSES') {
            const input = (body as { input?: Array<{ role?: string; content?: unknown }> }).input;
            const users = input?.filter((item) => item.role === 'user');
            expect(users?.[0]).toEqual({
              role: 'user',
              content: [
                { type: 'input_text', text: 'first image' },
                { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=' }
              ]
            });
            expect(users?.at(-1)).toEqual({ role: 'user', content: 'look again' });
          } else {
            const messages = (body as { messages?: Array<{ role?: string; content?: unknown }> })
              .messages;
            const users = messages?.filter((message) => message.role === 'user');
            expect(users?.[0]).toMatchObject({
              role: 'user',
              content: [
                {
                  type: 'image',
                  source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' }
                },
                { type: 'text', text: 'first image' }
              ]
            });
          }
        }
      );
      const adapter =
        protocol === 'OPENAI_RESPONSES'
          ? new OpenAiResponsesAdapter(configuration(protocol, baseUrl))
          : new AnthropicMessagesAdapter(configuration(protocol, baseUrl));
      await collect(
        adapter.start(
          {
            system: 'system',
            messages: [
              { role: 'user', content: 'first image', images: [image] },
              { role: 'assistant', content: 'seen' },
              { role: 'user', content: 'look again' }
            ],
            tools: []
          },
          new AbortController().signal
        )
      );
    }
  });
  it('uses HTTP image URLs without repeating base64 in either protocol', async () => {
    const image = {
      mimeType: 'image/png',
      url: 'https://images.example.test/session/image.png?signature=stable',
      urlExpiresAt: Date.now() + 60_000
    };
    for (const protocol of ['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const) {
      const wires: Record<string, unknown>[] = [];
      const baseUrl = await sseServer(
        protocol === 'OPENAI_RESPONSES'
          ? [{ type: 'response.completed', response: { usage: {} } }]
          : [
              { type: 'message_start', message: { id: 'm', usage: {} } },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
              { type: 'message_stop' }
            ],
        (body) => {
          wires.push(body as Record<string, unknown>);
        }
      );
      const adapter =
        protocol === 'OPENAI_RESPONSES'
          ? new OpenAiResponsesAdapter(configuration(protocol, baseUrl))
          : new AnthropicMessagesAdapter(configuration(protocol, baseUrl));
      const messages: ModelRequest['messages'] = [
        {
          role: 'user',
          content: 'first image',
          images: [image, { ...image, url: `${image.url}-other` }]
        },
        { role: 'assistant', content: 'seen' },
        { role: 'tool_call', callId: 'call_1', name: 'view_image', arguments: {} },
        { role: 'tool', callId: 'call_1', content: 'Viewed image.', images: [image] }
      ];
      for (const roundMessages of [messages, [...messages, { role: 'user', content: 'next' }]]) {
        await collect(
          adapter.start(
            {
              system: 'system',
              messages: roundMessages,
              tools: [],
              promptCacheKey: 'session-1'
            },
            new AbortController().signal
          )
        );
      }
      expect(wires).toHaveLength(2);
      for (const wire of wires) {
        const serialized = JSON.stringify(wire);
        expect(serialized).not.toContain('data:image/png;base64');
        expect(serialized).not.toContain('dataBase64');
        if (protocol === 'OPENAI_RESPONSES') {
          expect(serialized.match(/input_image/g)).toHaveLength(3);
          expect(serialized).toContain(`"image_url":"${image.url}"`);
        } else {
          expect(serialized.match(/"type":"image"/g)).toHaveLength(3);
          expect(serialized).toContain(`"source":{"type":"url","url":"${image.url}"}`);
        }
      }
      const [first, second] = wires;
      if (protocol === 'OPENAI_RESPONSES') {
        const prefix = first.input as unknown[];
        expect((second.input as unknown[]).slice(0, prefix.length)).toEqual(prefix);
        expect(wires.map((wire) => wire.prompt_cache_key)).toEqual(['session-1', 'session-1']);
      } else {
        const withoutCacheBreakpoints = (value: unknown) =>
          JSON.parse(
            JSON.stringify(value, (key, child) => (key === 'cache_control' ? undefined : child))
          );
        const prefix = first.messages as unknown[];
        expect(
          withoutCacheBreakpoints((second.messages as unknown[]).slice(0, prefix.length))
        ).toEqual(withoutCacheBreakpoints(prefix));
        expect(JSON.stringify(second)).toContain('"cache_control":{"type":"ephemeral"}');
      }
    }
  });
  it('keeps expired published URLs unchanged in either protocol', async () => {
    const image = {
      mimeType: 'image/png',
      url: 'https://images.example.test/session/expired.png?signature=expired',
      urlExpiresAt: Date.now() - 1
    };
    for (const protocol of ['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const) {
      let wire: Record<string, unknown> | undefined;
      const baseUrl = await sseServer(
        protocol === 'OPENAI_RESPONSES'
          ? [{ type: 'response.completed', response: { usage: {} } }]
          : [
              { type: 'message_start', message: { id: 'm', usage: {} } },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
              { type: 'message_stop' }
            ],
        (body) => {
          wire = body as Record<string, unknown>;
        }
      );
      const adapter =
        protocol === 'OPENAI_RESPONSES'
          ? new OpenAiResponsesAdapter(configuration(protocol, baseUrl))
          : new AnthropicMessagesAdapter(configuration(protocol, baseUrl));
      await collect(
        adapter.start(
          {
            system: 'system',
            messages: [{ role: 'user', content: 'image', images: [image] }],
            tools: []
          },
          new AbortController().signal
        )
      );
      const serialized = JSON.stringify(wire);
      expect(serialized).toContain(image.url);
      expect(serialized).not.toContain(image.dataBase64);
      expect(serialized).not.toContain('data:image/png;base64');
    }
  });
  it('retries a rate-limited request before streaming starts', async () => {
    let requests = 0;
    const server = createServer((_request, response) => {
      requests++;
      if (requests < 3) {
        response.writeHead(429, { 'retry-after': '0' });
        response.end('limited');
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        'data: {"type":"message_start","message":{"id":"m","usage":{}}}\n\n' +
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{}}\n\n' +
          'data: {"type":"message_stop"}\n\n'
      );
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('server unavailable');
    const events = await collect(
      new AnthropicMessagesAdapter(
        configuration('ANTHROPIC_MESSAGES', `http://127.0.0.1:${address.port}`)
      ).start(
        { system: 'system', messages: [{ role: 'user', content: 'hi' }], tools: [] },
        new AbortController().signal
      )
    );
    expect(requests).toBe(3);
    expect(events).toContainEqual({ type: 'completed', reason: 'completed' });
  });
  it('retries transient model transport failures before streaming starts', async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests++;
      request.resume();
      if (requests < 3) {
        request.socket.destroy();
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        'data: {"type":"response.created","response":{"id":"resp_transport"}}\n\n' +
          'data: {"type":"response.completed","response":{"usage":{}}}\n\n'
      );
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('server unavailable');

    const events = await collect(
      new OpenAiResponsesAdapter(
        configuration('OPENAI_RESPONSES', `http://127.0.0.1:${address.port}`)
      ).start(
        { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
        new AbortController().signal
      )
    );

    expect(requests).toBe(3);
    expect(events).toContainEqual({ type: 'completed', reason: 'completed' });
  }, 30_000);
  it('does not replay an OpenAI request when a non-success response body resets', async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests++;
      request.resume();
      response.writeHead(403, {
        'content-type': 'application/json',
        'retry-after': '0'
      });
      response.write('{"error":');
      setImmediate(() => response.destroy());
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('server unavailable');

    await expect(
      collect(
        new OpenAiResponsesAdapter(
          configuration('OPENAI_RESPONSES', `http://127.0.0.1:${address.port}`)
        ).start(
          { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
          new AbortController().signal
        )
      )
    ).rejects.toBeTruthy();
    expect(requests).toBe(1);
  });
  it('retries a transient OpenAI SSE read failure before a semantic event', async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests++;
      request.resume();
      response.writeHead(200, { 'content-type': 'text/event-stream', 'retry-after': '0' });
      if (requests === 1) {
        response.write('data: {"type":"response.created","response":{"id":"resp_reset"}}\n\n');
        setImmediate(() => response.destroy());
        return;
      }
      response.end(
        'data: {"type":"response.created","response":{"id":"resp_after_reset"}}\n\n' +
          'data: {"type":"response.completed","response":{"usage":{}}}\n\n'
      );
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('server unavailable');

    const events = await collect(
      new OpenAiResponsesAdapter(
        configuration('OPENAI_RESPONSES', `http://127.0.0.1:${address.port}`)
      ).start(
        { system: 'system', messages: [{ role: 'user', content: 'continue' }], tools: [] },
        new AbortController().signal
      )
    );

    expect(requests).toBe(2);
    expect(events.filter((event) => event.type === 'response.started')).toEqual([
      { type: 'response.started', responseId: 'resp_after_reset' }
    ]);
    expect(events).toContainEqual({ type: 'completed', reason: 'completed' });
  });
});
