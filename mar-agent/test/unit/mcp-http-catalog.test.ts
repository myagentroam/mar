import { createServer } from 'node:http';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { describe, expect, it, vi } from 'vitest';
import { LocalAgentHost } from '../../src/host/local-agent-host.js';
import {
  LocalMcpClient,
  MarAgentMcpClientCache,
  MarAgentMcpClientPool
} from '../../src/host/mcp/index.js';

async function fixture(serverCount = 5, stateful = false, firstToolName = 'find_record') {
  let active = 0;
  let maximum = 0;
  let initializeCount = 0;
  let listCount = 0;
  let callCount = 0;
  const callAuthorizations: (string | undefined)[] = [];
  let session: string | undefined;
  let nextCallStatus: number | undefined;
  let pendingLists = 0;
  let malformed = false;
  let responseData: unknown;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    let text = '';
    for await (const chunk of request) text += String(chunk);
    const input = JSON.parse(text) as {
      id?: number;
      method: string;
      params?: { protocolVersion?: string; cursor?: string };
    };
    if (input.method === 'tools/call') {
      callCount++;
      callAuthorizations.push(request.headers.authorization);
    }
    if (
      stateful &&
      input.method !== 'initialize' &&
      request.headers['mcp-session-id'] !== session
    ) {
      response.writeHead(404).end();
      return;
    }
    if (input.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    let result: unknown;
    if (input.method === 'initialize') {
      initializeCount++;
      if (stateful) {
        if (request.headers['mcp-session-id'] !== undefined) {
          response.writeHead(400).end();
          return;
        }
        session = `session-${initializeCount}`;
        response.setHeader('Mcp-Session-Id', session);
      }
      active++;
      maximum = Math.max(maximum, active);
      if (active === Math.min(4, serverCount)) release();
      await barrier;
      active--;
      result = {
        protocolVersion: input.params?.protocolVersion,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'fixture', version: '1', title: 'Production records' },
        instructions: 'Discover production records.'
      };
    } else if (input.method === 'tools/list') {
      listCount++;
      pendingLists++;
      result = {
        tools: [
          {
            name: input.params?.cursor ? 'read_record' : firstToolName,
            description: 'Find production records',
            inputSchema: { type: 'object', properties: {} }
          }
        ],
        ...(!input.params?.cursor || malformed ? { nextCursor: 'second' } : {})
      };
    } else if (input.method === 'tools/call') {
      if (nextCallStatus !== undefined) {
        const status = nextCallStatus;
        nextCallStatus = undefined;
        response.writeHead(status).end();
        return;
      }
      result = responseData ?? { content: [{ type: 'text', text: 'ok' }] };
    } else result = {};
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: input.id, result }), () => {
      if (input.method === 'tools/list') pendingLists--;
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture address unavailable');
  return {
    servers: Array.from({ length: serverCount }, (_, index) => ({
      name: `records${index}`,
      transport: 'HTTP' as const,
      url: `http://127.0.0.1:${address.port}/mcp/${index}`
    })),
    stats: () => ({ maximum, initializeCount, listCount }),
    reply: (result: unknown) => {
      responseData = result;
    },
    callCount: () => callCount,
    callAuthorizations,
    expireSession: () => {
      session = undefined;
    },
    failNextCall: (status: number) => {
      nextCallStatus = status;
    },
    pendingLists: () => pendingLists,
    malformed: () => {
      malformed = true;
    },
    release,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

async function refreshAfterTtl(pool: MarAgentMcpClientPool) {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
  try {
    await pool.refreshForExecution();
  } finally {
    clock.mockRestore();
  }
}

describe('HTTP MCP catalog', () => {
  it('keeps native MCP binary blocks out of programmatic data without changing direct or business data', async () => {
    const f = await fixture(1);
    const client = new LocalMcpClient({ servers: f.servers, cwd: '/fixture' });
    const signal = new AbortController().signal;
    const call = { name: 'mcp__records0__find_record', arguments: {} };
    const structuredContent = { type: 'audio', data: 'ordinary' };
    const audio = { type: 'audio', mimeType: 'audio/wav' };
    const resource = { uri: 'file:///report.pdf', mimeType: 'application/pdf' };
    const content = [
      { ...audio, data: 'YWJj' },
      { type: 'resource', resource: { ...resource, blob: 'ZGVm' } }
    ];
    try {
      f.reply({ content, structuredContent });
      await client.prepare(signal);
      expect((await client.call(call, signal)).data).toEqual({ structuredContent, content });
      const nested = await client.call(call, signal, {
        sessionId: 's',
        executionId: 'e',
        caller: 'programmatic'
      });
      expect(nested.data).toEqual({
        structuredContent,
        content: [audio, { type: 'resource', resource }]
      });
    } finally {
      await client.close();
      await f.close();
    }
  });
  it('publishes and dispatches Host tools alongside a prepared HTTP client', async () => {
    const f = await fixture(1);
    const host = new LocalAgentHost({ homeDirectory: '/fixture', workspace: '/fixture' });
    const client = new LocalMcpClient({ servers: f.servers, cwd: '/fixture' });
    const signal = new AbortController().signal;
    const scope = { sessionId: 'session', executionId: 'execution' };
    const local = { name: 'host_local', description: 'Host tool', inputSchema: { type: 'object' } };
    const call = vi.fn(async () => ({ content: 'local result' }));
    try {
      await client.prepare(signal);
      const binding = host.bindExecutionExtensions({}, { tools: [local], call }, client);
      const catalogScope = { ...scope, claimExecutionScope: true };
      const { tools } = await host.listMcpToolCatalog(catalogScope);
      expect(tools.map(({ definition }) => definition.name)).toEqual(
        expect.arrayContaining([local.name, 'mcp__records0__find_record'])
      );
      for (const { definition, sourceIdentity, definitionRevision } of tools) {
        const result = await host.callMcpTool({ name: definition.name, arguments: {} }, signal, {
          ...scope,
          expectedTool: { sourceIdentity, definitionRevision }
        });
        expect(result.content).toBe(definition.name === local.name ? 'local result' : 'ok');
      }
      expect(call).toHaveBeenCalledOnce();
      expect(f.callCount()).toBe(2);
      host.unbindExecutionMcp(binding);
      expect((await host.listMcpToolCatalog(catalogScope)).tools).toEqual([]);
      await expect(
        host.callMcpTool({ name: local.name, arguments: {} }, signal, scope)
      ).rejects.toMatchObject({ code: 'MAR_AGENT_MCP_FAILED' });
      expect(call).toHaveBeenCalledOnce();
    } finally {
      await host.dispose();
      await client.close();
      await f.close();
    }
  });

  it.each(['expired catalog refresh', 'tool dispatch'] as const)(
    'replaces an expired HTTP session at the next %s without replaying the failed tool call',
    async (boundary) => {
      const f = await fixture(1, true);
      let pool: MarAgentMcpClientPool | undefined;
      try {
        pool = await MarAgentMcpClientPool.connect(f.servers, '/fixture');
        await pool.refreshForExecution();
        const catalog = pool.catalog();
        const binding = catalog.tools[0]!;
        const call = () => pool!.call(binding.definition.name, {}, undefined, binding);
        f.expireSession();
        if (boundary === 'tool dispatch') {
          await expect(call()).rejects.toMatchObject({ code: 404 });
          expect(f.stats().initializeCount).toBe(1);
          expect(f.callCount()).toBe(1);
        } else {
          await refreshAfterTtl(pool);
          expect(f.stats().initializeCount).toBe(2);
          expect(f.callCount()).toBe(0);
        }
        await expect(Promise.all([call(), call()])).resolves.toEqual([
          { content: 'ok' },
          { content: 'ok' }
        ]);
        expect(f.stats().initializeCount).toBe(2);
        expect(f.callCount()).toBe(boundary === 'tool dispatch' ? 3 : 2);
        expect(pool.catalog()).toEqual(catalog);
      } finally {
        await pool?.close();
        await f.close();
      }
    }
  );

  it.each([
    { stateful: true, status: 503 },
    { stateful: false, status: 404 }
  ])(
    'does not reconnect on HTTP $status when the session is not known to be lost (stateful: $stateful)',
    async ({ stateful, status }) => {
      const f = await fixture(1, stateful);
      let pool: MarAgentMcpClientPool | undefined;
      try {
        pool = await MarAgentMcpClientPool.connect(f.servers, '/fixture');
        const name = pool.definitions()[0]!.name;
        f.failNextCall(status);
        await expect(pool.call(name, {})).rejects.toMatchObject({ code: status });
        await expect(pool.call(name, {})).resolves.toEqual({ content: 'ok' });
        expect(f.stats().initializeCount).toBe(1);
        expect(f.callCount()).toBe(2);
      } finally {
        await pool?.close();
        await f.close();
      }
    }
  );

  it('does not forward credentials to a cross-origin redirect target', async () => {
    let receivedCredential: string | undefined;
    const target = createServer((request, response) => {
      receivedCredential = request.headers['x-mar-credential'] as string | undefined;
      response.writeHead(500).end();
    });
    target.listen(0, '127.0.0.1');
    await once(target, 'listening');
    const targetAddress = target.address();
    if (!targetAddress || typeof targetAddress === 'string')
      throw new Error('Fixture address unavailable');
    const redirect = createServer((_request, response) => {
      response.writeHead(302, { location: `http://127.0.0.1:${targetAddress.port}/mcp` }).end();
    });
    redirect.listen(0, '127.0.0.1');
    await once(redirect, 'listening');
    const address = redirect.address();
    if (!address || typeof address === 'string') throw new Error('Fixture address unavailable');
    try {
      await expect(
        MarAgentMcpClientPool.connect(
          [
            {
              name: 'records',
              transport: 'HTTP',
              url: `http://127.0.0.1:${address.port}/mcp`,
              headers: { 'x-mar-credential': 'fixture-secret' }
            }
          ],
          '/fixture'
        )
      ).rejects.toThrow();
      expect(receivedCredential).toBeUndefined();
    } finally {
      redirect.closeAllConnections();
      target.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => redirect.close(() => resolve())),
        new Promise<void>((resolve) => target.close(() => resolve()))
      ]);
    }
  });

  it('limits connection concurrency and reuses both connection and catalog across warm executions', async () => {
    const f = await fixture();
    const cache = new MarAgentMcpClientCache();
    try {
      const first = await cache.acquire(f.servers, '/fixture', { authorizationScope: 'actor-one' });
      expect(f.stats()).toEqual({ maximum: 4, initializeCount: 5, listCount: 10 });
      expect(first.pool.definitions()).toHaveLength(10);
      expect(first.pool.catalog().servers[0]?.instructions).toBe('Discover production records.');
      expect(first.pool.catalog().tools.every((tool) => tool.exposure === 'deferred')).toBe(true);
      await first.pool.refreshForExecution();
      expect(f.stats().listCount).toBe(10);
      await first.pool.refreshForExecution();
      expect(f.stats().listCount).toBe(10);
      const second = await cache.acquire(f.servers, '/fixture', {
        authorizationScope: 'actor-one'
      });
      expect(second.pool).toBe(first.pool);
      expect(f.stats().initializeCount).toBe(5);
      expect(f.stats().listCount).toBe(10);
      await first.release();
      await second.release();
    } finally {
      f.release();
      await cache.close();
      await f.close();
    }
  });

  it('reuses a stateless HTTP directory across executions without sharing request credentials', async () => {
    const f = await fixture(1);
    const clientCache = new MarAgentMcpClientCache();
    const client = (credential: string) =>
      new LocalMcpClient({
        servers: [
          {
            ...f.servers[0]!,
            lifecycle: 'EXECUTION',
            requestScopedHeaders: true,
            headers: { Authorization: credential }
          }
        ],
        cwd: '/fixture',
        connection: { authorizationScope: 'same-session' },
        clientCache
      });
    const a = client('Bearer first-execution');
    const b = client('Bearer second-execution');
    const signal = new AbortController().signal;
    const tool = { callId: 'read-1', name: 'mcp__records0__find_record', arguments: {} };
    try {
      await a.prepare(signal);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
      try {
        await b.prepare(signal);
      } finally {
        clock.mockRestore();
      }
      expect(a.catalog()).toBe(b.catalog());
      expect(f.stats()).toEqual({ maximum: 1, initializeCount: 1, listCount: 2 });
      await Promise.all([a.call(tool, signal), b.call(tool, signal)]);
      await a.close();
      await b.call(tool, signal);
      expect(f.callAuthorizations.sort()).toEqual([
        'Bearer first-execution',
        'Bearer second-execution',
        'Bearer second-execution'
      ]);
    } finally {
      await Promise.all([a.close(), b.close()]);
      await clientCache.close();
      await f.close();
    }
  });

  it.each([false, true])(
    'retains the reusable HTTP directory with isolated MCP and a process executor (%s)',
    async (withExecutor) => {
      const shared = await fixture(1);
      const isolated = await fixture(1);
      const clientCache = new MarAgentMcpClientCache();
      const spawn = vi.fn();
      const makeClient = (credential: string) =>
        new LocalMcpClient({
          servers: [
            {
              ...shared.servers[0]!,
              lifecycle: 'EXECUTION',
              requestScopedHeaders: true,
              headers: { Authorization: credential }
            },
            { ...isolated.servers[0]!, name: 'isolated', lifecycle: 'EXECUTION' }
          ],
          cwd: '/fixture',
          connection: {
            authorizationScope: 'same-session',
            ...(withExecutor ? { processExecutor: { spawn } } : {})
          },
          clientCache
        });
      const first = makeClient('Bearer first');
      const second = makeClient('Bearer second');
      const signal = new AbortController().signal;
      try {
        await first.prepare(signal);
        await first.close();
        await second.prepare(signal);
        expect(second.catalog().tools).toHaveLength(4);
        await second.call({ name: 'mcp__records0__find_record', arguments: {} }, signal);
        await second.call({ name: 'mcp__isolated__find_record', arguments: {} }, signal);
        expect(spawn).not.toHaveBeenCalled();
        expect(shared.stats()).toMatchObject({ initializeCount: 1, listCount: 2 });
        expect(shared.callAuthorizations).toEqual(['Bearer second']);
        expect(isolated.stats()).toMatchObject({ initializeCount: 2, listCount: 4 });
        expect(isolated.callAuthorizations).toEqual([undefined]);
      } finally {
        await first.close();
        await second.close();
        await clientCache.close();
        await Promise.all([shared.close(), isolated.close()]);
      }
    }
  );

  it('applies only explicitly configured caller rules to remote tool names', async () => {
    const f = await fixture(1, false, 'toString');
    let pool: MarAgentMcpClientPool | undefined;
    try {
      pool = await MarAgentMcpClientPool.connect(
        [
          {
            ...f.servers[0]!,
            defaultToolCallers: ['direct'],
            allowedToolCallers: { read_record: ['programmatic'] }
          }
        ],
        '/fixture'
      );
      expect(
        pool.catalog().tools.map(({ rawName, definition }) => [rawName, definition.allowedCallers])
      ).toEqual(
        expect.arrayContaining([
          ['toString', ['direct']],
          ['read_record', ['programmatic']]
        ])
      );
    } finally {
      await pool?.close();
      await f.close();
    }
  });

  it('lets queued HTTP servers refresh before repeating a dirty catalog sweep', async () => {
    const f = await fixture();
    let pool: MarAgentMcpClientPool | undefined;
    const originalList = Client.prototype.listTools;
    const list = vi.spyOn(Client.prototype, 'listTools');
    try {
      pool = await MarAgentMcpClientPool.connect(f.servers, '/fixture');
      await pool.refreshForExecution();
      const sweepOrder: Client[] = [];
      list.mockImplementation(async function (this: Client, ...args) {
        if (args[0]?.cursor === undefined) {
          sweepOrder.push(this);
          if (sweepOrder.length <= 4) {
            this.transport?.onmessage?.({
              jsonrpc: '2.0',
              method: 'notifications/tools/list_changed'
            });
          }
        }
        return originalList.apply(this, args);
      });
      await refreshAfterTtl(pool);
      await vi.waitFor(() => expect(sweepOrder).toHaveLength(9));
      expect(new Set(sweepOrder.slice(0, 5)).size).toBe(5);
    } finally {
      list.mockRestore();
      f.release();
      await pool?.close();
      await f.close();
    }
  });

  it('preserves a previous complete catalog when a refresh has repeated cursors', async () => {
    const f = await fixture();
    let pool: MarAgentMcpClientPool | undefined;
    try {
      pool = await MarAgentMcpClientPool.connect(f.servers, '/fixture');
      const before = pool.catalog();
      await pool.refreshForExecution();
      f.malformed();
      await expect(refreshAfterTtl(pool)).resolves.toBeUndefined();
      expect(f.stats().listCount).toBeGreaterThan(10);
      await vi.waitFor(() => expect(f.pendingLists()).toBe(0));
      expect(pool.catalog()).toEqual(before);
      await pool.close();
      expect(before.tools).toHaveLength(10);
    } finally {
      vi.restoreAllMocks();
      f.release();
      await pool?.close();
      await f.close();
    }
  });

  it('keeps source identity stable across same-principal token rotation but isolates actors and unknown pools', async () => {
    const f = await fixture(1);
    const cache = new MarAgentMcpClientCache();
    const leases: Array<{ pool: MarAgentMcpClientPool; release(): Promise<void> }> = [];
    const base = f.servers[0]!;
    try {
      const original = await cache.acquire(
        [
          {
            ...base,
            sourceIdentity: 'configured-installation',
            authorizationIdentity: 'actor-one',
            headers: { authorization: 'fixture-token-a' }
          }
        ],
        '/fixture',
        { authorizationScope: 'scope-one' }
      );
      leases.push(original);
      const rotated = await cache.acquire(
        [
          {
            ...base,
            sourceIdentity: 'configured-installation',
            authorizationIdentity: 'actor-one',
            headers: { authorization: 'fixture-token-b' }
          }
        ],
        '/fixture',
        { authorizationScope: 'scope-one' }
      );
      leases.push(rotated);
      expect(rotated.pool).not.toBe(original.pool);
      expect(rotated.pool.catalog().tools[0]?.sourceIdentity).toBe(
        original.pool.catalog().tools[0]?.sourceIdentity
      );

      const otherScope = await cache.acquire(
        [
          {
            ...base,
            sourceIdentity: 'configured-installation',
            authorizationIdentity: 'actor-one',
            headers: { authorization: 'fixture-token-b' }
          }
        ],
        '/fixture',
        { authorizationScope: 'scope-two' }
      );
      leases.push(otherScope);
      expect(otherScope.pool.catalog().tools[0]?.sourceIdentity).not.toBe(
        rotated.pool.catalog().tools[0]?.sourceIdentity
      );

      const otherActor = await cache.acquire(
        [
          {
            ...base,
            sourceIdentity: 'configured-installation',
            authorizationIdentity: 'actor-two',
            headers: { authorization: 'fixture-token-b' }
          }
        ],
        '/fixture',
        { authorizationScope: 'scope-one' }
      );
      leases.push(otherActor);
      expect(otherActor.pool.catalog().tools[0]?.sourceIdentity).not.toBe(
        rotated.pool.catalog().tools[0]?.sourceIdentity
      );

      const unknown = { name: base.name, transport: base.transport, url: base.url };
      const unknownFirst = await MarAgentMcpClientPool.connect([unknown], '/fixture', {
        authorizationScope: 'unknown-scope'
      });
      const unknownSecond = await MarAgentMcpClientPool.connect([unknown], '/fixture', {
        authorizationScope: 'unknown-scope'
      });
      try {
        expect(unknownFirst.catalog().tools[0]?.sourceIdentity).not.toBe(
          unknownSecond.catalog().tools[0]?.sourceIdentity
        );
      } finally {
        await Promise.all([unknownFirst.close(), unknownSecond.close()]);
      }
    } finally {
      await Promise.all(leases.map((lease) => lease.release()));
      await cache.close();
      await f.close();
    }
  });

  it('preserves a stable definition-change code at the MCP call boundary', async () => {
    const f = await fixture(1);
    let pool: MarAgentMcpClientPool | undefined;
    try {
      pool = await MarAgentMcpClientPool.connect([f.servers[0]!], '/fixture');
      const tool = pool.catalog().tools[0]!;
      await expect(
        pool.call(tool.definition.name, {}, undefined, {
          sourceIdentity: tool.sourceIdentity,
          definitionRevision: 'stale-definition'
        })
      ).rejects.toMatchObject({ code: 'MAR_AGENT_MCP_TOOL_DEFINITION_CHANGED' });
    } finally {
      await pool?.close();
      await f.close();
    }
  });
});
