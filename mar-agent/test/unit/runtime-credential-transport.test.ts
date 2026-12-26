import {
  servers,
  homes,
  responseEvents,
  startServer,
  dynamicConfiguration,
  collect
} from './support/runtime-credential-transport-fixture.js';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LocalAgentHost } from '../../src/host.js';
import { SecretValue, createAgent } from '../../src/index.js';
import { OpenAiResponsesAdapter } from '../../src/model/openai-responses.js';
import { type ModelEvent } from '../../src/model/contracts.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import {
  startHttp2ResponsesServer,
  startHttps1ResponsesServer,
  startResponsesWebSocketServer
} from './support/responses-transport-servers.js';
function toolResponseEvents(
  callId = 'exec-1',
  tool: {
    responseId: string;
    itemId?: string;
    name: string;
    arguments: Record<string, unknown>;
  } = {
    responseId: 'response-tool',
    itemId: 'function-call-1',
    name: 'run_command',
    arguments: { command: 'pwd', yieldMs: 1_000, timeoutMs: 10_000 }
  }
) {
  return [
    {
      type: 'response.metadata',
      headers: { 'x-codex-turn-state': 'turn-state-1' }
    },
    {
      type: 'response.created',
      response: { id: tool.responseId }
    },
    {
      type: 'response.output_item.done',
      item: {
        type: 'function_call',
        id: tool.itemId ?? `function-${callId}`,
        call_id: callId,
        name: tool.name,
        arguments: JSON.stringify(tool.arguments)
      }
    },
    {
      type: 'response.completed',
      response: {
        id: tool.responseId,
        usage: {
          input_tokens: 10,
          output_tokens: 2,
          input_tokens_details: {}
        }
      }
    }
  ];
}
function finalResponseEvents(responseId = 'response-final', answer = 'Completed') {
  return [
    {
      type: 'response.created',
      response: { id: responseId }
    },
    {
      type: 'response.output_item.done',
      item: {
        type: 'message',
        id: `${responseId}-message`,
        role: 'assistant',
        phase: 'final_answer',
        status: 'completed',
        content: [{ type: 'output_text', text: answer }]
      }
    },
    {
      type: 'response.completed',
      response: {
        id: responseId,
        usage: {
          input_tokens: 12,
          output_tokens: 2,
          input_tokens_details: {}
        }
      }
    }
  ];
}
async function expectWebSocketContinuationFallback(input: {
  readonly failedEvents: readonly unknown[];
  readonly closeAfterRequestIndexes: readonly number[];
  readonly credentialRevisionChanges: boolean;
  readonly continuationRequestSent: boolean;
  readonly expectedConnections?: number;
}): Promise<void> {
  const server = await startResponsesWebSocketServer([], {
    responsesByRequest: input.continuationRequestSent
      ? [
          toolResponseEvents(),
          input.failedEvents,
          finalResponseEvents('response-recovered', 'Recovered')
        ]
      : [toolResponseEvents(), finalResponseEvents('response-recovered', 'Recovered')],
    closeAfterRequestIndexes: input.closeAfterRequestIndexes
  });
  servers.push(server.server);
  let acquisitions = 0;
  const provider = {
    acquire: vi.fn(async () => {
      acquisitions++;
      const revision = input.credentialRevisionChanges && acquisitions >= 3 ? 2 : 1;
      return {
        revision,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue(`ws-token-${revision}`),
        headers: {}
      };
    }),
    invalidate: vi.fn(),
    close: vi.fn(async () => undefined)
  };
  const adapter = new OpenAiResponsesAdapter(
    dynamicConfiguration(server.baseUrl, provider, { transport: 'WEBSOCKET' })
  );
  const turn = (
    adapter as unknown as {
      createTurnSession(): {
        start(
          request: Parameters<OpenAiResponsesAdapter['start']>[0],
          signal: AbortSignal
        ): AsyncIterable<ModelEvent>;
        close(): Promise<void>;
      };
    }
  ).createTurnSession();
  const callItem = {
    type: 'function_call',
    id: 'function-call-1',
    call_id: 'exec-1',
    name: 'run_command',
    arguments: JSON.stringify({ command: 'pwd', yieldMs: 1_000, timeoutMs: 10_000 })
  };

  try {
    await collect(
      turn.start(
        {
          system: 'Reply.',
          messages: [{ role: 'user', content: 'Run pwd' }],
          tools: []
        },
        new AbortController().signal
      )
    );
    const events = await collect(
      turn.start(
        {
          system: 'Reply.',
          messages: [
            { role: 'user', content: 'Run pwd' },
            {
              role: 'provider',
              provider: 'OPENAI_RESPONSES',
              providerModelId: 'codex',
              content: '',
              item: callItem
            },
            {
              role: 'tool_call',
              callId: 'exec-1',
              name: 'run_command',
              arguments: JSON.parse(callItem.arguments),
              content: ''
            },
            {
              role: 'tool',
              callId: 'exec-1',
              content: '/workspace'
            }
          ],
          tools: []
        },
        new AbortController().signal
      )
    );

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'text.completed', text: 'Recovered' })
    );
    expect(server.connections()).toBe(input.expectedConnections ?? 2);
    expect(server.requests).toHaveLength(input.continuationRequestSent ? 3 : 2);
    if (input.continuationRequestSent)
      expect(server.requests[1]).toMatchObject({
        previous_response_id: 'response-tool',
        input: [{ type: 'function_call_output', call_id: 'exec-1', output: '/workspace' }]
      });
    const fallbackRequest = server.requests[input.continuationRequestSent ? 2 : 1];
    expect(fallbackRequest).not.toHaveProperty('previous_response_id');
    expect(fallbackRequest).toMatchObject({
      input: expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: 'Run pwd' }),
        expect.objectContaining({ type: 'function_call', call_id: 'exec-1' }),
        expect.objectContaining({ type: 'function_call_output', call_id: 'exec-1' })
      ])
    });
  } finally {
    await turn.close();
    await adapter.close();
  }
}

describe('MAR Agent runtime credentials', () => {
  it('uses the direct Codex Responses endpoint instead of inserting an OpenAI v1 segment', async () => {
    let requestPath: string | undefined;
    const server = await startServer((request, response) => {
      requestPath = request.url;
      request.resume();
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(
          responseEvents()
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join('')
        );
      });
    });
    const provider = {
      acquire: vi.fn(async () => ({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('token'),
        headers: {}
      })),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };

    await collect(
      new OpenAiResponsesAdapter(
        dynamicConfiguration(`${server.baseUrl}/backend-api/codex`, provider)
      ).start(
        {
          system: 'Reply.',
          messages: [{ role: 'user', content: 'Hello' }],
          tools: []
        },
        new AbortController().signal
      )
    );

    expect(requestPath).toBe('/backend-api/codex/responses');
  });
  it('acquires Bearer and extra headers per HTTP attempt and retries one prelude 401', async () => {
    const requests: Array<Record<string, string | string[] | undefined>> = [];
    const server = await startServer((request, response) => {
      requests.push(request.headers);
      request.resume();
      request.on('end', () => {
        if (requests.length === 1) {
          response.writeHead(401, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'unauthorized', message: 'expired' } }));
          return;
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(
          responseEvents()
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join('')
        );
      });
    });
    const acquire = vi
      .fn()
      .mockResolvedValueOnce({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('first-token'),
        headers: {
          'ChatGPT-Account-ID': new SecretValue('account-1'),
          originator: 'myagentroam'
        }
      })
      .mockResolvedValueOnce({
        revision: 2,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('second-token'),
        headers: {
          'ChatGPT-Account-ID': new SecretValue('account-1'),
          originator: 'myagentroam'
        }
      });
    const invalidate = vi.fn();
    const provider = { acquire, invalidate, close: vi.fn(async () => undefined) };

    const events = await collect(
      new OpenAiResponsesAdapter(dynamicConfiguration(server.baseUrl, provider)).start(
        {
          system: 'Reply.',
          messages: [{ role: 'user', content: 'Hello' }],
          tools: []
        },
        new AbortController().signal
      )
    );

    expect(events).toContainEqual({
      type: 'text.completed',
      itemId: 'message-1',
      phase: 'final_answer',
      text: 'Completed'
    });
    expect(acquire.mock.calls.map(([reason]) => reason)).toEqual(['REQUEST', 'UNAUTHORIZED']);
    expect(invalidate).toHaveBeenCalledWith(1);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      authorization: 'Bearer first-token',
      'chatgpt-account-id': 'account-1',
      originator: 'myagentroam'
    });
    expect(requests[1]).toMatchObject({ authorization: 'Bearer second-token' });
  });
  it('sends the product user agent by default and lets credential headers override it', async () => {
    const requests: Array<Record<string, string | string[] | undefined>> = [];
    const server = await startServer((request, response) => {
      requests.push(request.headers);
      request.resume();
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(
          responseEvents()
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join('')
        );
      });
    });
    const providerWith = (headers: Readonly<Record<string, SecretValue | string>>) => ({
      acquire: vi.fn(async () => ({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('token'),
        headers
      })),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    });
    const run = (provider: ReturnType<typeof providerWith>) =>
      collect(
        new OpenAiResponsesAdapter(dynamicConfiguration(server.baseUrl, provider)).start(
          {
            system: 'Reply.',
            messages: [{ role: 'user', content: 'Hello' }],
            tools: []
          },
          new AbortController().signal
        )
      );

    await run(providerWith({}));
    await run(providerWith({ 'user-agent': 'CredentialUA/9.9' }));

    expect(requests).toHaveLength(2);
    expect(requests[0]?.['user-agent']).toMatch(/^MyAgentRoam\/.+ \(.+; .+\)$/);
    expect(requests[1]?.['user-agent']).toBe('CredentialUA/9.9');
  });
  it('does not invalidate or replay a 401 after a semantic event was published', async () => {
    let requests = 0;
    const server = await startServer((request, response) => {
      requests++;
      request.resume();
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(
          [
            ...responseEvents('Visible').slice(0, 2),
            { type: 'error', code: 'unauthorized', message: 'expired' }
          ]
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join('')
        );
      });
    });
    const invalidate = vi.fn();
    const provider = {
      acquire: vi.fn(async () => ({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('single-token'),
        headers: {}
      })),
      invalidate,
      close: vi.fn(async () => undefined)
    };
    const received: ModelEvent[] = [];

    await expect(
      (async () => {
        for await (const event of new OpenAiResponsesAdapter(
          dynamicConfiguration(server.baseUrl, provider)
        ).start(
          {
            system: 'Reply.',
            messages: [{ role: 'user', content: 'Hello' }],
            tools: []
          },
          new AbortController().signal
        ))
          received.push(event);
      })()
    ).rejects.toMatchObject({ code: 'unauthorized' });

    expect(received).toContainEqual({
      type: 'text.completed',
      itemId: 'message-1',
      phase: 'final_answer',
      text: 'Visible'
    });
    expect(requests).toBe(1);
    expect(invalidate).not.toHaveBeenCalled();
  });
  it('does not invalidate credentials for an HTTP 403 response', async () => {
    let requests = 0;
    const server = await startServer((request, response) => {
      requests++;
      request.resume();
      request.on('end', () => {
        response.writeHead(403, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'forbidden' } }));
      });
    });
    const invalidate = vi.fn();
    const provider = {
      acquire: vi.fn(async () => ({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('single-token'),
        headers: {}
      })),
      invalidate,
      close: vi.fn(async () => undefined)
    };

    await expect(
      collect(
        new OpenAiResponsesAdapter(dynamicConfiguration(server.baseUrl, provider)).start(
          {
            system: 'Reply.',
            messages: [{ role: 'user', content: 'Do not retry forbidden requests' }],
            tools: []
          },
          new AbortController().signal
        )
      )
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_MODEL_AUTH_FAILED',
      details: expect.objectContaining({ status: 403 })
    });

    expect(requests).toBe(1);
    expect(provider.acquire).toHaveBeenCalledOnce();
    expect(invalidate).not.toHaveBeenCalled();
  });
  it('does not forward dynamic credential headers across an HTTP redirect', async () => {
    let redirectedRequests = 0;
    const redirected = await startServer((request, response) => {
      redirectedRequests++;
      request.resume();
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        responseEvents()
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join('')
      );
    });
    const source = await startServer((request, response) => {
      request.resume();
      request.on('end', () => {
        response.writeHead(307, {
          location: `${redirected.baseUrl}/v1/responses`
        });
        response.end();
      });
    });
    const provider = {
      acquire: vi.fn(async () => ({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('redirect-token'),
        headers: { 'ChatGPT-Account-ID': new SecretValue('redirect-account') }
      })),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };

    await expect(
      collect(
        new OpenAiResponsesAdapter(dynamicConfiguration(source.baseUrl, provider)).start(
          {
            system: 'Reply.',
            messages: [{ role: 'user', content: 'Do not follow redirects' }],
            tools: []
          },
          new AbortController().signal
        )
      )
    ).rejects.toBeDefined();
    expect(redirectedRequests).toBe(0);
  });
  it('uses an ALPN-negotiated HTTP/2 connection for explicit H2 transport', async () => {
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
    const server = await startHttp2ResponsesServer(responseEvents());
    servers.push(server.server);
    const provider = {
      acquire: vi.fn(async () => ({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('h2-token'),
        headers: {}
      })),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };

    const events = await collect(
      new OpenAiResponsesAdapter(
        dynamicConfiguration(server.baseUrl, provider, {
          transport: 'HTTP',
          httpVersion: '2'
        })
      ).start(
        {
          system: 'Reply.',
          messages: [{ role: 'user', content: 'Hello over H2' }],
          tools: []
        },
        new AbortController().signal
      )
    );

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'text.completed', text: 'Completed' })
    );
    expect(server.protocols).toEqual(['h2']);
    expect(server.requests).toHaveLength(1);
  });
  it('fails explicit HTTP/2 transport when ALPN does not negotiate H2', async () => {
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
    const server = await startHttps1ResponsesServer(responseEvents());
    servers.push(server.server);
    const provider = {
      acquire: vi.fn(async () => ({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('h2-token'),
        headers: {}
      })),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };

    await expect(
      collect(
        new OpenAiResponsesAdapter(
          dynamicConfiguration(server.baseUrl, provider, {
            transport: 'HTTP',
            httpVersion: '2'
          })
        ).start(
          {
            system: 'Reply.',
            messages: [{ role: 'user', content: 'Do not downgrade' }],
            tools: []
          },
          new AbortController().signal
        )
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_MODEL_CONNECTION_FAILED' });
    expect(server.requests()).toBe(0);
  });
  it('sends full input on a new Responses WebSocket', async () => {
    const server = await startResponsesWebSocketServer(responseEvents());
    servers.push(server.server);
    const acquire = vi.fn(async () => ({
      revision: 1,
      expiresAt: Date.now() + 60_000,
      bearer: new SecretValue('ws-token'),
      headers: { originator: 'myagentroam' }
    }));
    const provider = {
      acquire,
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };

    const events = await collect(
      new OpenAiResponsesAdapter(
        dynamicConfiguration(server.baseUrl, provider, { transport: 'WEBSOCKET' })
      ).start(
        {
          system: 'Reply.',
          messages: [{ role: 'user', content: 'Hello over WebSocket' }],
          tools: []
        },
        new AbortController().signal
      )
    );

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'text.completed', text: 'Completed' })
    );
    expect(server.connections()).toBe(1);
    expect(server.handshakes[0]).toMatchObject({
      authorization: 'Bearer ws-token',
      originator: 'myagentroam',
      'openai-beta': 'responses_websockets=2026-02-06'
    });
    expect(server.requests).toEqual([
      expect.objectContaining({
        type: 'response.create',
        store: false,
        input: [
          { role: 'developer', content: [{ type: 'input_text', text: 'Reply.' }] },
          { role: 'user', content: 'Hello over WebSocket' }
        ],
        stream: true
      })
    ]);
    expect(server.requests[0]).not.toHaveProperty('previous_response_id');
    expect(server.requests[0]).not.toHaveProperty('instructions');
    expect(acquire.mock.calls.map(([reason]) => reason)).toEqual(['REQUEST', 'REQUEST']);
  });
  it('reuses one turn-scoped WebSocket for strict incremental continuation and sticky state', async () => {
    const server = await startResponsesWebSocketServer([], {
      responsesByConnection: [[toolResponseEvents(), finalResponseEvents()]]
    });
    servers.push(server.server);
    const provider = {
      acquire: vi.fn(async () => ({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('ws-token'),
        headers: {}
      })),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };
    const adapter = new OpenAiResponsesAdapter(
      dynamicConfiguration(server.baseUrl, provider, { transport: 'WEBSOCKET' })
    );
    const turn = (
      adapter as unknown as {
        createTurnSession(): {
          start(
            request: Parameters<OpenAiResponsesAdapter['start']>[0],
            signal: AbortSignal
          ): AsyncIterable<ModelEvent>;
          close(): Promise<void>;
        };
      }
    ).createTurnSession();
    const callItem = {
      type: 'function_call',
      id: 'function-call-1',
      call_id: 'exec-1',
      name: 'run_command',
      arguments: JSON.stringify({ command: 'pwd', yieldMs: 1_000, timeoutMs: 10_000 })
    };

    try {
      await collect(
        turn.start(
          {
            system: 'Reply.',
            messages: [{ role: 'user', content: 'Run pwd' }],
            tools: []
          },
          new AbortController().signal
        )
      );
      const events = await collect(
        turn.start(
          {
            system: 'Reply.',
            messages: [
              { role: 'user', content: 'Run pwd' },
              {
                role: 'provider',
                provider: 'OPENAI_RESPONSES',
                providerModelId: 'codex',
                content: '',
                item: callItem
              },
              {
                role: 'tool_call',
                callId: 'exec-1',
                name: 'run_command',
                arguments: { command: 'pwd', yieldMs: 1_000, timeoutMs: 10_000 },
                content: ''
              },
              {
                role: 'tool',
                callId: 'exec-1',
                content: '/workspace'
              }
            ],
            tools: []
          },
          new AbortController().signal
        )
      );

      expect(events).toContainEqual(
        expect.objectContaining({ type: 'text.completed', text: 'Completed' })
      );
      expect(events).not.toContainEqual(
        expect.objectContaining({ type: 'unknown', nativeType: 'response.metadata' })
      );
      expect(server.connections()).toBe(1);
      expect(server.requests).toHaveLength(2);
      expect(server.requests[0]).not.toHaveProperty('previous_response_id');
      expect(server.requests[1]).toMatchObject({
        previous_response_id: 'response-tool',
        input: [
          {
            type: 'function_call_output',
            call_id: 'exec-1',
            output: '/workspace'
          }
        ],
        client_metadata: {
          'x-codex-turn-state': 'turn-state-1'
        }
      });
    } finally {
      await turn.close();
      await adapter.close();
    }
  });
  it('reconnects and retries full history when a WebSocket continuation id is invalid', async () => {
    await expectWebSocketContinuationFallback({
      failedEvents: [
        {
          type: 'error',
          status: 400,
          error: {
            type: 'invalid_request_error',
            message: 'Invalid `previous_response_id`.'
          }
        }
      ],
      closeAfterRequestIndexes: [],
      credentialRevisionChanges: false,
      continuationRequestSent: true
    });
  });
  it('reconnects and retries full history when a WebSocket continuation closes before a semantic event', async () => {
    await expectWebSocketContinuationFallback({
      failedEvents: [
        {
          type: 'response.queued',
          response: { id: 'response-dropped', status: 'queued' }
        },
        {
          type: 'response.created',
          response: { id: 'response-dropped' }
        },
        {
          type: 'response.in_progress',
          response: { id: 'response-dropped', status: 'in_progress' }
        },
        {
          type: 'responsesapi.websocket_timing',
          response_id: 'response-dropped'
        }
      ],
      closeAfterRequestIndexes: [1],
      credentialRevisionChanges: false,
      continuationRequestSent: true
    });
  }, 30_000);
  it('replays full history after reconnecting for a credential revision change', async () => {
    await expectWebSocketContinuationFallback({
      failedEvents: [],
      closeAfterRequestIndexes: [],
      credentialRevisionChanges: true,
      continuationRequestSent: false,
      expectedConnections: 2
    });
  });
  it('keeps the MAR Agent tool continuation on one WebSocket turn session', async () => {
    const invalidContinuation = {
      type: 'error',
      status: 400,
      error: {
        type: 'invalid_request_error',
        message: 'Invalid `previous_response_id`.'
      }
    };
    const server = await startResponsesWebSocketServer([], {
      responsesByRequest: [
        toolResponseEvents(),
        [
          { type: 'response.created', response: { id: 'response-agent-final' } },
          ...['Tool ', 'completed'].flatMap((text, content_index) => [
            {
              type: 'response.output_text.delta',
              item_id: 'answer',
              content_index,
              phase: 'final_answer',
              delta: text
            },
            {
              type: 'response.output_text.done',
              item_id: 'answer',
              content_index,
              phase: 'final_answer',
              text
            }
          ]),
          {
            type: 'response.output_item.done',
            item: {
              type: 'message',
              id: 'answer',
              role: 'assistant',
              phase: 'final_answer',
              status: 'completed',
              content: ['Tool ', 'completed'].map((text) => ({ type: 'output_text', text }))
            }
          },
          finalResponseEvents('response-agent-final').at(-1)!
        ],
        [invalidContinuation]
      ]
    });
    servers.push(server.server);
    const provider = {
      acquire: vi.fn(async () => ({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('ws-token'),
        headers: {}
      })),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-websocket-turn-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const agent = await createAgent({
      mode: 'normal',
      host: new LocalAgentHost({ homeDirectory: home, workspace }),
      models: [
        dynamicConfiguration(server.baseUrl, provider, {
          transport: 'WEBSOCKET'
        })
      ]
    });

    try {
      const session = await agent.createSession({ workspace, title: 'WebSocket continuation' });
      await expect(session.run({ prompt: 'Run pwd' }).result()).resolves.toMatchObject({
        status: 'completed',
        finalAnswer: 'Tool completed'
      });
      expect(server.connections()).toBe(1);
      expect(server.requests).toHaveLength(2);
      expect(server.requests[1]).toMatchObject({
        previous_response_id: 'response-tool',
        input: [
          expect.objectContaining({
            type: 'function_call_output',
            call_id: 'exec-1',
            output: expect.stringContaining(workspace)
          })
        ],
        client_metadata: {
          'x-codex-turn-state': 'turn-state-1'
        }
      });
    } finally {
      await agent.dispose();
    }
  });
  it.each([
    { scenario: 'normal acknowledgement', failFirstAck: false },
    { scenario: 'failed first acknowledgement', failFirstAck: true }
  ])('keeps Skill tool results paired across rounds: $scenario', async ({ failFirstAck }) => {
    const loadSkill = vi
      .fn(async () => 'Updated workflow guidance.')
      .mockResolvedValueOnce('Original workflow guidance.')
      .mockResolvedValueOnce('Original workflow guidance.');
    const server = await startResponsesWebSocketServer([], {
      responsesByRequest: [
        ...[1, 2, 3, 4].map((index) =>
          toolResponseEvents(`load-${index}`, {
            responseId: `response-load-${index}`,
            name: 'skill_load',
            arguments: { name: 'workflow' }
          })
        ),
        finalResponseEvents('response-skill-final')
      ]
    });
    servers.push(server.server);
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-websocket-skill-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    host.bindExecutionExtensions({
      tools: [],
      skills: [
        { name: 'workflow', description: 'A workflow.', requiredTools: [], load: loadSkill }
      ],
      executeTool: async () => ({ content: 'Unexpected host tool invocation' })
    });
    const store = await JsonlSessionStore.open(home);
    let failedAck = false;
    if (failFirstAck) {
      const write = store.writeContextualWorldState.bind(store);
      vi.spyOn(store, 'writeContextualWorldState').mockImplementation(async (sessionId, state) => {
        const world = state as { pendingSkills?: unknown; entries: readonly { kind: string }[] };
        if (
          !failedAck &&
          world.pendingSkills === undefined &&
          world.entries.some((entry) => entry.kind === 'loaded-skill')
        ) {
          failedAck = true;
          throw new Error('Skill acknowledgement sidecar write failed');
        }
        await write(sessionId, state);
      });
    }
    const agent = await createAgent({
      mode: 'normal',
      host,
      sessionStore: store,
      models: [
        dynamicConfiguration(
          server.baseUrl,
          {
            acquire: async () => ({
              revision: 1,
              expiresAt: Date.now() + 60_000,
              bearer: new SecretValue('ws-token'),
              headers: {}
            }),
            invalidate: () => {},
            close: async () => {}
          },
          { transport: 'WEBSOCKET' }
        )
      ]
    });
    try {
      const session = await agent.createSession({
        workspace,
        title: 'WebSocket Skill replacement'
      });
      await expect(session.run({ prompt: 'Load the workflow' }).result()).resolves.toMatchObject({
        status: 'completed',
        finalAnswer: 'Completed'
      });
      expect(loadSkill).toHaveBeenCalledTimes(4);
      expect(failedAck).toBe(failFirstAck);
      expect(server.connections()).toBe(1);
      expect(server.requests).toHaveLength(5);
      for (const index of failFirstAck ? [1, 4] : [1, 2, 4])
        expect(server.requests[index]).toMatchObject({
          previous_response_id: `response-load-${index}`,
          input: expect.arrayContaining([
            expect.objectContaining({ type: 'function_call_output', call_id: `load-${index}` })
          ])
        });
      if (failFirstAck) {
        const retryDelivery = server.requests[2]!;
        expect(retryDelivery.input).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'function_call', call_id: 'load-2' }),
            expect.objectContaining({ type: 'function_call_output', call_id: 'load-2' })
          ])
        );
        expect(retryDelivery).not.toHaveProperty('previous_response_id');
        expect(JSON.stringify(retryDelivery.input)).toContain('Original workflow guidance.');
      }
      const replay = server.requests[3]!;
      expect(replay.previous_response_id).toBe('response-load-3');
      expect(replay.input).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'function_call_output', call_id: 'load-3' })
        ])
      );
      const replayedHistory = JSON.stringify(replay.input);
      expect(replayedHistory).toContain('Updated workflow guidance.');
      expect(replayedHistory).not.toContain('Original workflow guidance.');
    } finally {
      await agent.dispose();
      await store.close();
    }
  });
});
