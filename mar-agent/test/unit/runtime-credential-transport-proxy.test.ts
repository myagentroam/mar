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
import WebSocket from 'ws';
import { LocalAgentHost } from '../../src/host.js';
import { SecretValue, createAgent } from '../../src/index.js';
import * as modelHttp from '../../src/model/http.js';
import { OpenAiResponsesAdapter } from '../../src/model/openai-responses.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import {
  startHttp2ResponsesServer,
  startSocks5Proxy,
  startResponsesWebSocketServer
} from './support/responses-transport-servers.js';

describe('MAR Agent runtime credentials', () => {
  it('preserves structured top-level WebSocket errors', async () => {
    const server = await startResponsesWebSocketServer([
      {
        type: 'error',
        status: 400,
        error: {
          type: 'invalid_request_error',
          message: 'Store must be set to false'
        }
      }
    ]);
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

    await expect(
      collect(
        new OpenAiResponsesAdapter(
          dynamicConfiguration(server.baseUrl, provider, { transport: 'WEBSOCKET' })
        ).start(
          {
            system: 'Reply.',
            messages: [{ role: 'user', content: 'Expose the structured error' }],
            tools: []
          },
          new AbortController().signal
        )
      )
    ).rejects.toMatchObject({
      code: 'invalid_request_error',
      message: expect.stringContaining('Store must be set to false'),
      details: { status: 400 }
    });
  });
  it('invalidates and retries one WebSocket handshake 401 before semantic events', async () => {
    const server = await startResponsesWebSocketServer(responseEvents(), {
      handshakeStatuses: [401]
    });
    servers.push(server.server);
    const acquire = vi.fn(async (reason: 'REQUEST' | 'UNAUTHORIZED' | 'RECONNECT') => ({
      revision: reason === 'REQUEST' ? 1 : 2,
      expiresAt: Date.now() + 60_000,
      bearer: new SecretValue(reason === 'REQUEST' ? 'expired-token' : 'fresh-token'),
      headers: {}
    }));
    const invalidate = vi.fn();
    const provider = {
      acquire,
      invalidate,
      close: vi.fn(async () => undefined)
    };

    const events = await collect(
      new OpenAiResponsesAdapter(
        dynamicConfiguration(server.baseUrl, provider, { transport: 'WEBSOCKET' })
      ).start(
        {
          system: 'Reply.',
          messages: [{ role: 'user', content: 'Retry the handshake' }],
          tools: []
        },
        new AbortController().signal
      )
    );

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'text.completed', text: 'Completed' })
    );
    expect(invalidate).toHaveBeenCalledWith(1);
    expect(acquire.mock.calls.map(([reason]) => reason)).toEqual([
      'REQUEST',
      'UNAUTHORIZED',
      'UNAUTHORIZED'
    ]);
    expect(server.handshakes).toHaveLength(2);
    expect(server.connections()).toBe(1);
  });
  it('does not send a WebSocket request after cancellation during credential resolution', async () => {
    const server = await startResponsesWebSocketServer(responseEvents(), {
      closeWhenEmpty: false
    });
    servers.push(server.server);
    let resolveSecondAcquire!: () => void;
    let markSecondAcquireStarted!: () => void;
    const secondAcquireStarted = new Promise<void>(
      (resolve) => (markSecondAcquireStarted = resolve)
    );
    const secondAcquireRelease = new Promise<void>((resolve) => (resolveSecondAcquire = resolve));
    let acquisitions = 0;
    const provider = {
      acquire: vi.fn(async () => {
        acquisitions++;
        if (acquisitions === 2) {
          markSecondAcquireStarted();
          await secondAcquireRelease;
        }
        return {
          revision: acquisitions,
          expiresAt: Date.now() + 60_000,
          bearer: new SecretValue('ws-token'),
          headers: {}
        };
      }),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };
    const controller = new AbortController();
    const reason = new Error('cancel during credential resolution');
    const pending = collect(
      new OpenAiResponsesAdapter(
        dynamicConfiguration(server.baseUrl, provider, { transport: 'WEBSOCKET' })
      ).start(
        {
          system: 'Reply.',
          messages: [{ role: 'user', content: 'Do not send after cancellation' }],
          tools: []
        },
        controller.signal
      )
    );
    let settled = false;
    const completion = pending.then(
      () => {
        settled = true;
        return undefined;
      },
      (error: unknown) => {
        settled = true;
        return error;
      }
    );
    try {
      await secondAcquireStarted;
      controller.abort(reason);
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 500 });
      await expect(completion).resolves.toBe(reason);
      expect(provider.close).not.toHaveBeenCalled();
      expect(server.requests).toHaveLength(0);
      await vi.waitFor(() => expect(server.closedConnections()).toBe(1));
    } finally {
      resolveSecondAcquire();
      await completion;
    }
  });
  it('does not retry a deterministic WebSocket protocol error', async () => {
    const server = await startResponsesWebSocketServer([], {
      rawResponseFrames: [Buffer.from([0x81, 0x02, 0xc3, 0x28])]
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

    await expect(
      collect(
        new OpenAiResponsesAdapter(
          dynamicConfiguration(server.baseUrl, provider, { transport: 'WEBSOCKET' })
        ).start(
          {
            system: 'Reply.',
            messages: [{ role: 'user', content: 'Reject invalid WebSocket data' }],
            tools: []
          },
          new AbortController().signal
        )
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_MODEL_PROTOCOL_ERROR', retryable: false });

    expect(server.connections()).toBe(1);
    expect(provider.acquire).toHaveBeenCalledTimes(2);
  });
  it('rejects dynamic credential headers reserved by Responses transports', async () => {
    let httpRequests = 0;
    const httpServer = await startServer((request, response) => {
      httpRequests++;
      request.resume();
      response.end();
    });
    const httpProvider = {
      acquire: vi.fn(async () => ({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('http-token'),
        headers: { 'session-id': 'credential-controlled-session' }
      })),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };

    await expect(
      collect(
        new OpenAiResponsesAdapter(dynamicConfiguration(httpServer.baseUrl, httpProvider)).start(
          {
            system: 'Reply.',
            messages: [{ role: 'user', content: 'Protect HTTP headers' }],
            tools: [],
            promptCacheKey: 'sdk-session'
          },
          new AbortController().signal
        )
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_MODEL_CONFIG_INVALID' });
    expect(httpRequests).toBe(0);

    const webSocketServer = await startResponsesWebSocketServer(responseEvents());
    servers.push(webSocketServer.server);
    const webSocketProvider = {
      acquire: vi.fn(async () => ({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('ws-token'),
        headers: { 'sec-websocket-key': 'credential-controlled-key' }
      })),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };

    await expect(
      collect(
        new OpenAiResponsesAdapter(
          dynamicConfiguration(webSocketServer.baseUrl, webSocketProvider, {
            transport: 'WEBSOCKET'
          })
        ).start(
          {
            system: 'Reply.',
            messages: [{ role: 'user', content: 'Protect WebSocket headers' }],
            tools: []
          },
          new AbortController().signal
        )
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_MODEL_CONFIG_INVALID' });
    expect(webSocketServer.handshakes).toHaveLength(0);
  });
  it('fails closed when a request-scoped SOCKS5 proxy is unavailable', async () => {
    let directRequests = 0;
    const direct = await startServer((request, response) => {
      directRequests++;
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
        bearer: new SecretValue('proxy-token'),
        headers: {},
        socks5Url: new SecretValue('socks5://127.0.0.1:1')
      })),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };

    await expect(
      collect(
        new OpenAiResponsesAdapter(dynamicConfiguration(direct.baseUrl, provider)).start(
          {
            system: 'Reply.',
            messages: [{ role: 'user', content: 'Never connect directly' }],
            tools: [],
            retryState: { attempts: 0, maxAttempts: 1 }
          },
          new AbortController().signal
        )
      )
    ).rejects.toBeDefined();
    expect(directRequests).toBe(0);
  });
  it('routes HTTP/1.1 through authenticated SOCKS5 with proxy-side DNS', async () => {
    const target = await startServer((request, response) => {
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
    const targetUrl = new URL(target.baseUrl);
    const proxy = await startSocks5Proxy({
      targetPort: Number(targetUrl.port),
      username: 'proxy-user',
      password: 'proxy-pass'
    });
    servers.push(proxy.server);
    const provider = {
      acquire: vi.fn(async () => ({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('proxy-token'),
        headers: {},
        socks5Url: new SecretValue(proxy.url)
      })),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };

    const events = await collect(
      new OpenAiResponsesAdapter(
        dynamicConfiguration(`http://model.internal:${targetUrl.port}`, provider)
      ).start(
        {
          system: 'Reply.',
          messages: [{ role: 'user', content: 'Proxy this request' }],
          tools: []
        },
        new AbortController().signal
      )
    );

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'text.completed', text: 'Completed' })
    );
    expect(proxy.destinations).toEqual([{ host: 'model.internal', port: Number(targetUrl.port) }]);
    expect(proxy.authentications).toEqual([{ username: 'proxy-user', password: 'proxy-pass' }]);
  });
  it('keeps Host-provided web_fetch outside the request-scoped model SOCKS5 proxy', async () => {
    let webFetchRequests = 0;
    const webTarget = await startServer((request, response) => {
      webFetchRequests++;
      request.resume();
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('NODE_LOCAL_FETCH');
      });
    });
    let modelRequests = 0;
    const modelTarget = await startServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        modelRequests++;
        const events =
          modelRequests === 1
            ? [
                { type: 'response.created', response: { id: 'response-tool' } },
                {
                  type: 'response.output_item.done',
                  item: {
                    type: 'function_call',
                    id: 'web-fetch-item',
                    call_id: 'web-fetch-call',
                    name: 'web_fetch',
                    arguments: JSON.stringify({
                      url: `${webTarget.baseUrl}/resource`,
                      mode: 'http'
                    })
                  }
                },
                { type: 'response.completed', response: { usage: {} } }
              ]
            : responseEvents('Fetched locally');
        if (modelRequests === 2)
          expect(JSON.parse(body)).toMatchObject({
            input: expect.arrayContaining([
              expect.objectContaining({
                type: 'function_call_output',
                call_id: 'web-fetch-call',
                output: expect.stringContaining('NODE_LOCAL_FETCH')
              })
            ])
          });
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
      });
    });
    const modelUrl = new URL(modelTarget.baseUrl);
    const proxy = await startSocks5Proxy({ targetPort: Number(modelUrl.port) });
    servers.push(proxy.server);
    const acquire = vi.fn(async () => ({
      revision: 1,
      expiresAt: Date.now() + 60_000,
      bearer: new SecretValue('proxy-token'),
      headers: {},
      socks5Url: new SecretValue(proxy.url)
    }));
    const provider = {
      acquire,
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-web-fetch-proxy-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const configuration = dynamicConfiguration(`http://model.internal:${modelUrl.port}`, provider);
    const agent = await createAgent({
      mode: 'normal',
      host: new LocalAgentHost({
        homeDirectory: home,
        workspace,
        extensions: {
          tools: [
            {
              name: 'web_fetch',
              description: 'Fetch a web resource.',
              inputSchema: {
                type: 'object',
                properties: {
                  url: { type: 'string' },
                  mode: { type: 'string', enum: ['http', 'browser'] }
                },
                required: ['url', 'mode']
              }
            }
          ],
          executeTool: async (call, context) => {
            const input = call.arguments as { url: string };
            const response = await fetch(input.url, { signal: context.signal });
            if (!response.ok) throw new Error(`WEB_FETCH_HTTP_${response.status}`);
            return { content: await response.text() };
          }
        }
      }),
      models: [configuration]
    });

    try {
      const session = await agent.createSession({ workspace, title: 'Proxy isolation' });
      await expect(session.run({ prompt: 'Fetch the resource.' }).result()).resolves.toMatchObject({
        status: 'completed',
        finalAnswer: 'Fetched locally'
      });
      expect(modelRequests).toBe(2);
      expect(webFetchRequests).toBe(1);
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(proxy.destinations).toEqual([
        { host: 'model.internal', port: Number(modelUrl.port) },
        { host: 'model.internal', port: Number(modelUrl.port) }
      ]);
    } finally {
      await agent.dispose();
    }
  });
  it('routes explicit HTTP/2 through SOCKS5 without protocol downgrade', async () => {
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
    const target = await startHttp2ResponsesServer(responseEvents());
    servers.push(target.server);
    const targetUrl = new URL(target.baseUrl);
    const proxy = await startSocks5Proxy({ targetPort: Number(targetUrl.port) });
    servers.push(proxy.server);
    const provider = {
      acquire: vi.fn(async () => ({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('proxy-h2-token'),
        headers: {},
        socks5Url: new SecretValue(proxy.url)
      })),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };

    const events = await collect(
      new OpenAiResponsesAdapter(
        dynamicConfiguration(`https://model.internal:${targetUrl.port}`, provider, {
          transport: 'HTTP',
          httpVersion: '2'
        })
      ).start(
        {
          system: 'Reply.',
          messages: [{ role: 'user', content: 'Proxy H2' }],
          tools: []
        },
        new AbortController().signal
      )
    );

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'text.completed', text: 'Completed' })
    );
    expect(target.protocols).toEqual(['h2']);
    expect(proxy.destinations).toEqual([{ host: 'model.internal', port: Number(targetUrl.port) }]);
  });
  it('routes Responses WebSocket through request-scoped SOCKS5', async () => {
    const target = await startResponsesWebSocketServer(responseEvents());
    servers.push(target.server);
    const targetUrl = new URL(target.baseUrl);
    const proxy = await startSocks5Proxy({ targetPort: Number(targetUrl.port) });
    servers.push(proxy.server);
    const provider = {
      acquire: vi.fn(async () => ({
        revision: 1,
        expiresAt: Date.now() + 60_000,
        bearer: new SecretValue('proxy-ws-token'),
        headers: {},
        socks5Url: new SecretValue(proxy.url)
      })),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    };

    const events = await collect(
      new OpenAiResponsesAdapter(
        dynamicConfiguration(`http://model.internal:${targetUrl.port}`, provider, {
          transport: 'WEBSOCKET'
        })
      ).start(
        {
          system: 'Reply.',
          messages: [{ role: 'user', content: 'Proxy WebSocket' }],
          tools: []
        },
        new AbortController().signal
      )
    );

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'text.completed', text: 'Completed' })
    );
    expect(proxy.destinations).toEqual([{ host: 'model.internal', port: Number(targetUrl.port) }]);
  });
  it('reconnects a prelude WebSocket close with RECONNECT credentials', async () => {
    const server = await startResponsesWebSocketServer([[], responseEvents()]);
    servers.push(server.server);
    const acquire = vi.fn(async () => ({
      revision: 1,
      expiresAt: Date.now() + 60_000,
      bearer: new SecretValue('ws-token'),
      headers: {}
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
          messages: [{ role: 'user', content: 'Reconnect' }],
          tools: []
        },
        new AbortController().signal
      )
    );

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'text.completed', text: 'Completed' })
    );
    expect(server.connections()).toBe(2);
    expect(acquire.mock.calls.map(([reason]) => reason)).toEqual([
      'REQUEST',
      'REQUEST',
      'RECONNECT',
      'RECONNECT'
    ]);
  }, 30_000);
  it('retries a WebSocket close after non-semantic response lifecycle events', async () => {
    const server = await startResponsesWebSocketServer([], {
      responsesByRequest: [
        [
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
        responseEvents()
      ],
      closeAfterRequestIndexes: [0]
    });
    servers.push(server.server);
    const acquire = vi.fn(async () => ({
      revision: 1,
      expiresAt: Date.now() + 60_000,
      bearer: new SecretValue('ws-token'),
      headers: {}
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
          messages: [{ role: 'user', content: 'Retry after lifecycle events' }],
          tools: []
        },
        new AbortController().signal
      )
    );

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'text.completed', text: 'Completed' })
    );
    expect(events.filter((event) => event.type === 'response.started')).toEqual([
      { type: 'response.started', responseId: 'response-1' }
    ]);
    expect(events.some((event) => event.type === 'unknown')).toBe(false);
    expect(server.connections()).toBe(2);
    expect(server.requests).toHaveLength(2);
    expect(acquire.mock.calls.map(([reason]) => reason)).toEqual([
      'REQUEST',
      'REQUEST',
      'RECONNECT',
      'RECONNECT'
    ]);
  }, 30_000);
  it('cancels an active Responses WebSocket without replaying it', async () => {
    const server = await startResponsesWebSocketServer([], { closeWhenEmpty: false });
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
    const controller = new AbortController();
    const reason = new Error('cancel websocket');
    const pending = collect(
      new OpenAiResponsesAdapter(
        dynamicConfiguration(server.baseUrl, provider, { transport: 'WEBSOCKET' })
      ).start(
        {
          system: 'Reply.',
          messages: [{ role: 'user', content: 'Wait' }],
          tools: []
        },
        controller.signal
      )
    );
    await vi.waitFor(() => expect(server.requests).toHaveLength(1));

    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    await vi.waitFor(() => expect(server.closedConnections()).toBe(1));
    expect(server.connections()).toBe(1);
  });
  it('records exhausted WebSocket EPIPE attempts before a later execution succeeds', async () => {
    const retryWait = vi.spyOn(modelHttp, 'waitForModelRetry').mockResolvedValue(undefined);
    const server = await startResponsesWebSocketServer(responseEvents('Recovered after continue'));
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
    const originalSend = WebSocket.prototype.send;
    let sendFailures = 0;
    vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (
      this: WebSocket,
      ...args: unknown[]
    ) {
      if (sendFailures < 5) {
        sendFailures++;
        const callback = args.findLast(
          (value): value is (error?: Error) => void => typeof value === 'function'
        );
        if (callback === undefined) throw new Error('WebSocket send callback is required');
        queueMicrotask(() => callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
        return;
      }
      Reflect.apply(originalSend, this, args);
    } as WebSocket['send']);
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-websocket-epipe-log-'));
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
      const session = await agent.createSession({ workspace, title: 'WebSocket EPIPE log' });
      const failed = session.run({ prompt: 'Fail the current execution' });
      const failedEvents = (async () => {
        const events = [];
        for await (const event of failed) events.push(event);
        return events;
      })();
      const failedResult = await failed.result();
      expect(failedResult).toMatchObject({
        status: 'failed',
        errorCode: 'MAR_AGENT_MODEL_PROTOCOL_ERROR',
        errorMessage: expect.stringContaining('Model request failed after 5 attempts (4 retries).')
      });
      expect(failedResult.errorMessage).toContain('EPIPE');
      expect(await failedEvents).toContainEqual(
        expect.objectContaining({
          type: 'execution.failed',
          code: 'MAR_AGENT_MODEL_PROTOCOL_ERROR',
          message: expect.stringMatching(
            /Model request failed after 5 attempts \(4 retries\)\.[\s\S]*EPIPE/u
          )
        })
      );

      const continued = session.run({ prompt: 'Continue' });
      await expect(continued.result()).resolves.toMatchObject({
        status: 'completed',
        finalAnswer: 'Recovered after continue'
      });

      const store = await JsonlSessionStore.open(home);
      const records = await store.read(session.id);
      await store.close();
      const failedAttempts = records
        .filter(
          (record) => record.type === 'model.attempt' && record.executionId === failed.executionId
        )
        .map((record) => record.payload);
      const continuedAttempts = records
        .filter(
          (record) =>
            record.type === 'model.attempt' && record.executionId === continued.executionId
        )
        .map((record) => record.payload);

      expect(failedAttempts).toEqual([
        expect.objectContaining({
          purpose: 'EXECUTION',
          state: 'STARTED',
          protocol: 'OPENAI_RESPONSES',
          transport: 'WEBSOCKET',
          attempt: 1,
          maxAttempts: 5,
          continuation: false,
          credentialReason: 'REQUEST'
        }),
        expect.objectContaining({
          purpose: 'EXECUTION',
          state: 'FAILED',
          attempt: 1,
          semanticEventObserved: false,
          errorCode: 'MAR_AGENT_MODEL_PROTOCOL_ERROR',
          errorMessage: expect.stringContaining('EPIPE'),
          causeCode: 'EPIPE',
          retryable: true,
          willRetry: true,
          retryDelayMs: expect.any(Number),
          durationMs: expect.any(Number)
        }),
        expect.objectContaining({
          purpose: 'EXECUTION',
          state: 'STARTED',
          attempt: 2,
          credentialReason: 'RECONNECT'
        }),
        expect.objectContaining({
          purpose: 'EXECUTION',
          state: 'FAILED',
          attempt: 2,
          causeCode: 'EPIPE',
          retryable: true,
          willRetry: true,
          retryDelayMs: expect.any(Number)
        }),
        expect.objectContaining({
          purpose: 'EXECUTION',
          state: 'STARTED',
          attempt: 3,
          credentialReason: 'RECONNECT'
        }),
        expect.objectContaining({
          purpose: 'EXECUTION',
          state: 'FAILED',
          attempt: 3,
          causeCode: 'EPIPE',
          retryable: true,
          willRetry: true,
          retryDelayMs: expect.any(Number)
        }),
        expect.objectContaining({
          purpose: 'EXECUTION',
          state: 'STARTED',
          attempt: 4,
          credentialReason: 'RECONNECT'
        }),
        expect.objectContaining({
          purpose: 'EXECUTION',
          state: 'FAILED',
          attempt: 4,
          causeCode: 'EPIPE',
          retryable: true,
          willRetry: true,
          retryDelayMs: expect.any(Number)
        }),
        expect.objectContaining({
          purpose: 'EXECUTION',
          state: 'STARTED',
          attempt: 5,
          credentialReason: 'RECONNECT'
        }),
        expect.objectContaining({
          purpose: 'EXECUTION',
          state: 'FAILED',
          attempt: 5,
          causeCode: 'EPIPE',
          retryable: true,
          willRetry: false
        })
      ]);
      const retryDelays = failedAttempts
        .filter(
          (attempt): attempt is typeof attempt & { retryDelayMs: number } =>
            attempt.state === 'FAILED' && typeof attempt.retryDelayMs === 'number'
        )
        .map((attempt) => attempt.retryDelayMs);
      expect(retryDelays).toHaveLength(4);
      for (const [index, delay] of retryDelays.entries()) {
        expect(delay).toBeGreaterThanOrEqual((index + 1) * 5_000);
        expect(delay).toBeLessThanOrEqual((index + 1) * 5_000 + 3_000);
      }
      expect(continuedAttempts).toEqual([
        expect.objectContaining({
          purpose: 'EXECUTION',
          state: 'STARTED',
          attempt: 1,
          maxAttempts: 5,
          credentialReason: 'REQUEST'
        }),
        expect.objectContaining({
          purpose: 'EXECUTION',
          state: 'SUCCEEDED',
          attempt: 1,
          durationMs: expect.any(Number)
        })
      ]);
      expect(server.connections()).toBe(6);
      expect(server.requests).toHaveLength(1);
    } finally {
      retryWait.mockRestore();
      await agent.dispose();
    }
  });
});
