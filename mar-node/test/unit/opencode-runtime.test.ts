import { describe, expect, it, vi } from 'vitest';
import { OpenCode } from '@opencode/client';
import { createServer, type ServerResponse } from 'node:http';
import type { ChildProcess, spawn } from 'node:child_process';
import { OpenCodeServerClient } from '../../src/runner/opencode/opencode-server.js';
import {
  openCodeContextLimits,
  openCodeProfileModels,
  probeOpenCode,
  openCodeProbeResult
} from '../../src/opencode-runtime.js';

describe('OpenCode runtime', () => {
  it('preserves boundary-length model routes and excludes oversized IDs from both catalogs', () => {
    const provider = 'company';
    const boundary = 'm'.repeat(128 - provider.length - 1);
    const ids = [boundary, `${boundary}A`, `${boundary}B`];
    const catalog = {
      connected: [provider],
      all: [
        {
          id: provider,
          source: 'config' as const,
          models: Object.fromEntries(
            ids.map((id) => [id, { id, name: 'Model', limit: { context: 200_000 } }])
          )
        }
      ]
    };
    const supportedId = `${provider}/${boundary}`;
    expect(supportedId).toHaveLength(128);
    expect(openCodeProfileModels(catalog)).toEqual([
      { id: supportedId, label: 'Model', supportedEfforts: [] }
    ]);
    expect([...openCodeContextLimits(catalog)]).toEqual([[supportedId, 200_000]]);
  });

  it('aborts an in-flight discovery HTTP request through the official SDK', async () => {
    const entered = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const server = createServer((_request, reply) => {
      reply.on('close', () => closed.resolve());
      entered.resolve();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string')
      throw new Error('Missing test server address');
    const client = new OpenCodeServerClient();
    Object.assign(client, {
      client: OpenCode.make({
        baseUrl: `http://127.0.0.1:${address.port}`
      })
    });
    const controller = new AbortController();
    const failure = new Error('NODE_STOPPED');
    const listing = client.sessions('/workspace', 100, controller.signal);
    const result = listing.catch((error: unknown) => error);
    try {
      await entered.promise;
      controller.abort(failure);
      expect(await result).toEqual(failure);
      await closed.promise;
    } finally {
      controller.abort(failure);
      server.closeAllConnections();
      await result;
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it('does not spawn a discovery backend after stop interrupts startup preparation', async () => {
    const spawnProcess = vi.fn(() => {
      throw new Error('UNEXPECTED_SPAWN');
    });
    const client = new OpenCodeServerClient({ spawnProcess });
    const starting = client.start().catch((error: unknown) => error);
    await client.stop();
    expect(await starting).toEqual(new Error('OPENCODE_SERVER_STOPPED'));
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('cancels startup health I/O and joins startup before a fresh backend can start', async () => {
    const entered = Promise.withResolvers<void>();
    const kill = vi.fn(() => true);
    const child = { exitCode: null, pid: undefined, kill } as unknown as ChildProcess;
    const spawnProcess = vi.fn(() => child);
    const fetchRequest = vi.fn(async (_url: unknown, input?: RequestInit) => {
      entered.resolve();
      return new Promise<Response>((_resolve, reject) => {
        input?.signal?.addEventListener('abort', () => reject(input.signal?.reason), {
          once: true
        });
      });
    });
    vi.stubGlobal('fetch', fetchRequest);
    const client = new OpenCodeServerClient({
      spawnProcess: spawnProcess as unknown as typeof spawn
    });
    const starting = client.start().catch((error: unknown) => error);
    try {
      await entered.promise;
      await client.stop();
      expect(await starting).toEqual(new Error('OPENCODE_SERVER_STOPPED'));
      expect(kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
      fetchRequest.mockResolvedValue(Response.json({ version: '2.6.7' }));
      await client.start();
      await client.stop();
      expect(spawnProcess).toHaveBeenCalledTimes(2);
      expect(kill).toHaveBeenCalledTimes(2);
    } finally {
      await client.stop();
      await starting;
      vi.unstubAllGlobals();
    }
  });

  it('waits for actual SSE response headers before announcing readiness and exposes clean EOF', async () => {
    const response = Promise.withResolvers<ServerResponse>();
    const server = createServer((_request, reply) => response.resolve(reply));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string')
      throw new Error('Missing test server address');
    const ready = vi.fn();
    const event = vi.fn();
    const client = new OpenCodeServerClient();
    Object.assign(client, {
      client: OpenCode.make({ baseUrl: `http://127.0.0.1:${address.port}` })
    });
    const abort = new AbortController();
    const subscription = client.subscribe('/workspace', abort.signal, event, ready);
    try {
      const reply = await response.promise;
      expect(ready).not.toHaveBeenCalled();
      reply.writeHead(200, { 'content-type': 'text/event-stream' });
      reply.end('data: {"type":"server.connected"}\n\n');
      await subscription;
      expect(ready).toHaveBeenCalledOnce();
      expect(event).toHaveBeenCalledExactlyOnceWith({ type: 'server.connected' });
    } finally {
      abort.abort();
      await subscription.catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it('rejects failed SSE establishment instead of retrying silently or reporting ready', async () => {
    const fetchRequest = vi.fn(async () => new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchRequest);
    const ready = vi.fn();
    const client = new OpenCodeServerClient();
    Object.assign(client, { client: OpenCode.make({ baseUrl: 'http://opencode.test' }) });
    try {
      await expect(
        client.subscribe('/workspace', new AbortController().signal, vi.fn(), ready)
      ).rejects.toThrow('503');
      expect(ready).not.toHaveBeenCalled();
      expect(fetchRequest).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('bounds SSE establishment without silently retrying', async () => {
    vi.useFakeTimers();
    const schedule = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const fetchRequest = vi.fn(
      async (_url: URL, request: { signal: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason), {
            once: true
          });
        })
    );
    vi.stubGlobal('fetch', fetchRequest);
    const client = new OpenCodeServerClient({ startTimeoutMs: 100 });
    Object.assign(client, { client: OpenCode.make({ baseUrl: 'http://opencode.test' }) });
    try {
      const subscription = client.subscribe('/workspace', new AbortController().signal, vi.fn());
      const failed = expect(subscription).rejects.toThrow('OPENCODE_EVENT_CONNECT_TIMEOUT');
      await vi.advanceTimersByTimeAsync(100);
      await failed;
      expect(fetchRequest).toHaveBeenCalledOnce();
      const deadline = schedule.mock.calls.findIndex(([, delay]) => delay === 100);
      expect(deadline).toBeGreaterThanOrEqual(0);
      expect(clear).toHaveBeenCalledWith(schedule.mock.results[deadline]?.value);
    } finally {
      schedule.mockRestore();
      clear.mockRestore();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('keeps an established SSE stream alive beyond the connection deadline and closes on abort', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode('data: {"type":"server.connected"}\n\n')
                );
              }
            }),
            {
              headers: { 'content-type': 'text/event-stream' }
            }
          )
      )
    );
    const client = new OpenCodeServerClient({ startTimeoutMs: 100 });
    Object.assign(client, { client: OpenCode.make({ baseUrl: 'http://opencode.test' }) });
    const ready = vi.fn();
    const abort = new AbortController();
    const done = vi.fn();
    const subscription = client.subscribe('/workspace', abort.signal, vi.fn(), ready).then(done);
    try {
      await vi.advanceTimersByTimeAsync(101);
      expect(ready).toHaveBeenCalledOnce();
      expect(done).not.toHaveBeenCalled();
      abort.abort();
      await subscription;
      expect(done).toHaveBeenCalledOnce();
    } finally {
      abort.abort();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('joins a 500-message history window before projecting turns across V2 page boundaries', async () => {
    const client = new OpenCodeServerClient();
    const filler = { type: 'system' };
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        data: [
          ...Array(199).fill(filler),
          {
            type: 'assistant',
            id: 'a',
            time: { created: 2 },
            model: { id: 'm', providerID: 'p' },
            content: []
          }
        ],
        cursor: { next: 'second' }
      })
      .mockResolvedValueOnce({
        data: [
          { type: 'user', id: 'u', time: { created: 1 }, text: 'test' },
          ...Array(199).fill(filler)
        ],
        cursor: { next: 'third' }
      })
      .mockResolvedValueOnce({ data: Array(100).fill(filler), cursor: { next: 'older' } })
      .mockResolvedValueOnce({ data: [filler], cursor: {} });
    Object.assign(client, { client: { message: { list } } });
    const page = await client.messagePage('/workspace', 'native', { limit: 500 });
    expect(list.mock.calls.map(([request]) => request)).toEqual([
      { sessionID: 'native', order: 'desc', limit: 200 },
      { sessionID: 'native', cursor: 'second', limit: 200 },
      { sessionID: 'native', cursor: 'third', limit: 100 },
      { sessionID: 'native', cursor: 'older', limit: 1 }
    ]);
    expect(page).toMatchObject({
      messages: [{ info: { id: 'u' } }, { info: { id: 'a', parentID: 'u' } }],
      nextCursor: 'older'
    });
  });

  it('paginates recovery messages back to the current Run boundary without replaying the full session', async () => {
    const message = (id: string, created: number) => ({
      type: 'user',
      id,
      time: { created },
      text: id
    });
    const messages = vi
      .fn()
      .mockResolvedValueOnce({
        data: [message('latest', 30)],
        cursor: { next: 'page-2' }
      })
      .mockResolvedValueOnce({
        data: [message('current', 20), message('old', 5)],
        cursor: { next: 'page-3' }
      });
    const client = new OpenCodeServerClient();
    Object.assign(client, { client: { message: { list: messages } } });
    const signal = new AbortController().signal;
    await expect(
      client.messages('/workspace', 'session-1', 100, { since: 10, signal })
    ).resolves.toMatchObject(
      ['old', 'current', 'latest'].map((id) => ({
        info: { id },
        parts: [{ type: 'text', text: id }]
      }))
    );
    expect(messages).toHaveBeenCalledTimes(2);
    expect(messages).toHaveBeenLastCalledWith(
      { sessionID: 'session-1', limit: 100, cursor: 'page-2' },
      { signal }
    );
  });

  it('appends session-level personal instructions through the session instructions API', async () => {
    const put = vi.fn(),
      switchModel = vi.fn();
    const promptAsync = vi.fn(async () => ({ data: {} }));
    const client = new OpenCodeServerClient();
    Object.assign(client, {
      client: { session: { prompt: promptAsync, switchModel, instructions: { entry: { put } } } }
    });

    await client.prompt({
      directory: '/workspace',
      sessionID: 'session-1',
      text: 'hello',
      model: 'provider/model',
      system: 'inspect the tests before execution'
    });

    expect(promptAsync).toHaveBeenCalledWith(expect.objectContaining({ text: 'hello' }));
    expect(put).toHaveBeenCalledWith({
      sessionID: 'session-1',
      key: 'mar',
      value: 'inspect the tests before execution'
    });
  });

  it('injects MCP through the dynamic interface without modifying Workspace configuration', async () => {
    const add = vi.fn(async () => ({ data: {} }));
    const update = vi.fn(async () => ({ data: {} }));
    const client = new OpenCodeServerClient();
    Object.assign(client, { client: { experimental: { mcp: { add } }, config: { update } } });

    await client.configureMcp('/workspace', {
      browser: { type: 'local', command: ['playwright-mcp', '--headless'] }
    });

    expect(add).toHaveBeenCalledWith({
      location: { directory: '/workspace' },
      server: 'browser',
      config: { type: 'local', command: ['playwright-mcp', '--headless'] }
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('uses session.fork with session, Workspace, and message-boundary parameters', async () => {
    const fork = vi.fn(async () => ({ id: 'forked-session' })),
      get = vi.fn(),
      list = vi.fn(async () => ({ data: [{ id: 'current' }] }));
    const client = new OpenCodeServerClient();
    Object.assign(client, { client: { session: { fork, message: { get } }, message: { list } } });
    const run = (boundary: string) => client.forkSession('/workspace', 'source-session', boundary);
    get.mockRejectedValueOnce({ _tag: 'MessageNotFoundError' });
    for (const boundary of ['before:missing', 'tip:old', 'legacy-raw-id'])
      await expect(run(boundary)).rejects.toThrow('SESSION_REWIND_TARGET_INVALID');
    get.mockRejectedValueOnce(new Error('unavailable'));
    await expect(run('before:existing')).rejects.toThrow('OPENCODE_REQUEST_FAILED');
    expect(fork).not.toHaveBeenCalled();
    await expect(run('before:message-2')).resolves.toEqual({ id: 'forked-session' });
    expect(get).toHaveBeenLastCalledWith({ sessionID: 'source-session', messageID: 'message-2' });
    expect(fork).toHaveBeenCalledWith({ sessionID: 'source-session', before: 'message-2' });
    await expect(run('tip:current')).resolves.toEqual({ id: 'forked-session' });
    expect(list).toHaveBeenLastCalledWith({ sessionID: 'source-session', order: 'desc', limit: 1 });
    expect(fork).toHaveBeenLastCalledWith({ sessionID: 'source-session' });
  });

  it('reuses one Server startup across concurrent requests', async () => {
    const client = new OpenCodeServerClient();
    const startServer = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    Object.assign(client, { startServer });

    await Promise.all([client.start(), client.start(), client.start()]);

    expect(startServer).toHaveBeenCalledOnce();
  });

  it('exposes only connected Provider models and preserves variant', () => {
    expect(
      openCodeProfileModels({
        connected: ['custom', 'opencode'],
        default: { custom: 'coder' },
        all: [
          {
            id: 'custom',
            name: 'Custom Gateway',
            source: 'config',
            models: {
              coder: {
                id: 'coder',
                name: 'Coder',
                limit: { context: 200_000 },
                variants: { low: {}, high: {}, disabled: { disabled: true } }
              }
            }
          },
          {
            id: 'opencode',
            name: 'OpenCode Zen',
            source: 'custom',
            models: { gateway: { id: 'gateway', name: 'Gateway' } }
          },
          { id: 'offline', name: 'Offline', models: { hidden: { id: 'hidden', name: 'Hidden' } } }
        ]
      })
    ).toEqual([
      {
        id: 'custom/coder',
        label: 'Coder',
        supportedEfforts: ['low', 'high']
      }
    ]);
    expect(
      openCodeContextLimits({
        connected: ['custom', 'opencode'],
        all: [
          {
            id: 'custom',
            source: 'config',
            models: { coder: { limit: { context: 200_000 } } }
          },
          {
            id: 'opencode',
            source: 'custom',
            models: { gateway: { limit: { context: 100_000 } } }
          }
        ]
      }).get('custom/coder')
    ).toBe(200_000);
    expect(
      openCodeContextLimits({
        connected: ['opencode'],
        all: [
          {
            id: 'opencode',
            source: 'custom',
            models: { gateway: { limit: { context: 100_000 } } }
          }
        ]
      }).has('opencode/gateway')
    ).toBe(false);
  });

  it('keeps the CLI probe version aligned with the SDK', () => {
    expect(openCodeProbeResult('1.18.20').compatible).toBe(false);
    expect(openCodeProbeResult('opencode v2.6.7')).toMatchObject({
      available: true,
      compatible: true,
      version: '2.6.7'
    });
    expect(probeOpenCode('definitely-not-installed-opencode')).toEqual({
      available: false,
      compatible: false
    });
  });
  it('projects V2 deltas and routes permission and form replies to their native session', async () => {
    const client = new OpenCodeServerClient();
    const permission = vi.fn(),
      reply = vi.fn();
    const sessionID = 'native';
    async function* subscribe() {
      yield { type: 'server.connected' };
      yield {
        type: 'session.text.delta',
        data: { sessionID, assistantMessageID: 'assistant', ordinal: 0, delta: 'Hello' }
      };
      yield {
        type: 'permission.asked',
        data: { sessionID, id: 'p', action: 'read', resources: ['file'] }
      };
      yield {
        type: 'form.created',
        data: {
          form: {
            sessionID,
            id: 'f',
            title: 'Choice',
            fields: [{ type: 'string', key: 'choice', options: [{ label: 'Yes', value: 'y' }] }]
          }
        }
      };
      yield { type: 'session.execution.succeeded', data: { sessionID } };
    }
    Object.assign(client, {
      client: {
        event: { subscribe },
        permission: { reply: permission },
        session: { form: { reply } }
      }
    });
    const events = vi.fn();
    await client.subscribe('/workspace', new AbortController().signal, events);
    expect(events).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'message.part.updated',
        properties: { part: expect.objectContaining({ text: 'Hello', messageID: 'assistant' }) }
      })
    );
    expect(events).toHaveBeenLastCalledWith({ type: 'session.idle', properties: { sessionID } });
    await client.replyPermission('/workspace', 'p', 'APPROVED');
    await client.replyQuestion('/workspace', 'f', [['Yes']]);
    expect(permission).toHaveBeenCalledWith({ sessionID, requestID: 'p', decision: 'once' });
    expect(reply).toHaveBeenCalledWith({ sessionID, formID: 'f', answer: { choice: 'y' } });
  });
  it('does not report queued or failed compaction as successful', async () => {
    const client = new OpenCodeServerClient(),
      get = vi
        .fn()
        .mockResolvedValueOnce({ type: 'compaction', status: 'failed' })
        .mockResolvedValueOnce({ type: 'compaction', status: 'completed' }),
      wait = vi.fn();
    Object.assign(client, {
      client: { session: { compact: async () => ({ id: 'm' }), wait, message: { get } } }
    });
    await expect(client.summarize('/workspace', 's', 'p/m')).rejects.toThrow(
      'OPENCODE_COMPACT_FAILED'
    );
    await client.summarize('/workspace', 's', 'p/m');
    expect(wait).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledWith({ sessionID: 's', messageID: 'm' });
  });
});

describe('OpenCode V2 recovery boundaries', () => {
  it('maps running sessions to busy during reconnect', async () => {
    const client = new OpenCodeServerClient();
    Object.assign(client, {
      client: { session: { active: async () => ({ native: { type: 'running' } }) } }
    });
    expect(await client.sessionStatus('/workspace', 'native')).toEqual({ type: 'busy' });
    expect(await client.sessionStatus('/workspace', 'other')).toEqual({ type: 'idle' });
  });
  it('preserves the parent and completion time after automatic compaction', async () => {
    const client = new OpenCodeServerClient();
    const data = [
      { id: 'idle', type: 'idle', outcome: 'failed', time: { created: 5 } },
      {
        id: 'a',
        type: 'assistant',
        model: { providerID: 'p', id: 'm' },
        agent: 'build',
        content: [{ type: 'text', text: 'continued' }],
        time: { created: 3, completed: 4 }
      },
      {
        id: 'c',
        type: 'compaction',
        reason: 'auto',
        status: 'completed',
        summary: 'private',
        time: { created: 2 }
      },
      { id: 'u', type: 'user', time: { created: 1 }, text: 'request' }
    ];
    Object.assign(client, { client: { message: { list: async () => ({ data, cursor: {} }) } } });
    const rows = await client.messages('/workspace', 'native');
    expect(rows).toContainEqual(
      expect.objectContaining({
        info: expect.objectContaining({ id: 'a', parentID: 'u' }),
        parts: [expect.objectContaining({ text: 'continued', time: { end: 4 } })]
      })
    );
    expect(JSON.stringify(rows)).not.toContain('private');
    expect(rows.at(-1)).toMatchObject({ info: { role: 'idle', error: expect.anything() } });
  });
  it('keeps the original live parent after compaction and ignores other sessions', async () => {
    const client = new OpenCodeServerClient(),
      sessionID = 's';
    async function* subscribe() {
      yield { type: 'session.inbox.delivered', data: { sessionID, inboxID: 'u' } };
      yield {
        type: 'session.compaction.started',
        data: { sessionID, inputID: 'c', reason: 'auto' }
      };
      yield { type: 'session.compaction.ended', id: 'summary', data: { sessionID } };
      yield {
        type: 'session.step.started',
        data: { sessionID, assistantMessageID: 'a', model: { id: 'm', providerID: 'p' } }
      };
      yield { type: 'session.execution.succeeded', data: { sessionID: 'other' } };
    }
    Object.assign(client, { client: { event: { subscribe } } });
    const emit = vi.fn();
    await client.subscribe('/workspace', new AbortController().signal, emit, undefined, sessionID);
    expect(emit).toHaveBeenCalledWith({
      type: 'message.updated',
      properties: { info: expect.objectContaining({ id: 'a', parentID: 'u' }) }
    });
    expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'session.idle' }));
  });
  it('does not enqueue a prompt after cancellation during model selection', async () => {
    const client = new OpenCodeServerClient(),
      abort = new AbortController(),
      prompt = vi.fn(),
      put = vi.fn();
    Object.assign(client, {
      client: {
        session: {
          switchModel: async () => abort.abort(),
          instructions: { entry: { put } },
          prompt
        }
      }
    });
    await expect(
      client.prompt({
        directory: '/workspace',
        sessionID: 's',
        model: 'p/m',
        text: 'hello',
        signal: abort.signal
      })
    ).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
  });
});
