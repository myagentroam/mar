import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MCP_CATALOG_LIMITS, MarAgentMcpClientPool } from '../../src/host/mcp/index.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

async function fixture(
  options: {
    readonly initialNotification?: boolean;
    readonly heldLists?: readonly number[];
    readonly failedLists?: readonly number[];
    readonly listChanged?: boolean;
    readonly sse?: boolean;
  } = {}
) {
  const sseReady = deferred<void>();
  const secondSseGet = deferred<void>();
  const releaseReconnect = deferred<void>();
  const sseReconnected = deferred<void>();
  const listStarted = Array.from({ length: 16 }, () => deferred<void>());
  const listFinished = Array.from({ length: 16 }, () => deferred<void>());
  const abortedList = deferred<void>();
  const gates = new Map((options.heldLists ?? []).map((count) => [count, deferred<void>()]));
  const held = new Set(options.heldLists ?? []);
  const failed = new Set(options.failedLists ?? []);
  let sseResponse: ServerResponse | undefined;
  let sseGets = 0;
  let listCount = 0;

  const notify = async () => {
    if (!sseResponse) throw new Error('MCP SSE stream is not connected.');
    await new Promise<void>((resolve, reject) => {
      sseResponse!.write(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/tools/list_changed',
          params: {}
        })}\n\n`,
        (error) => (error ? reject(error) : resolve())
      );
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  const server = createServer((request, response) => {
    void (async () => {
      if (request.method === 'GET') {
        if (options.sse === false) {
          response.writeHead(405).end();
          return;
        }
        const reconnecting = ++sseGets === 2;
        if (reconnecting) {
          secondSseGet.resolve();
          await releaseReconnect.promise;
        }
        response.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        response.write(': connected\n\n');
        sseResponse = response;
        sseReady.resolve();
        if (reconnecting) sseReconnected.resolve();
        response.on('close', () => {
          if (sseResponse === response) sseResponse = undefined;
        });
        return;
      }
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      let body = '';
      for await (const chunk of request) body += String(chunk);
      const message = JSON.parse(body) as {
        id?: number | string;
        method: string;
        params?: { protocolVersion?: string };
      };
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      if (message.method === 'initialize') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: message.params?.protocolVersion,
              capabilities: { tools: { listChanged: options.listChanged ?? true } },
              serverInfo: { name: 'notification-fixture', version: '1' }
            }
          })
        );
        return;
      }
      if (message.method !== 'tools/list') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
        return;
      }

      const count = ++listCount;
      listStarted[count - 1]?.resolve();
      response.on('close', () => {
        if (!response.writableEnded) abortedList.resolve();
      });
      if (count === 1 && options.initialNotification) {
        await sseReady.promise;
        await notify();
      }
      if (held.has(count)) await gates.get(count)!.promise;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      if (failed.has(count)) {
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32000, message: 'Fixture catalog refresh failed.' }
          }),
          () => listFinished[count - 1]?.resolve()
        );
        return;
      }
      response.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            tools: [
              {
                name: 'lookup',
                description: `Catalog generation ${count}`,
                inputSchema: { type: 'object', properties: {} }
              }
            ]
          }
        }),
        () => listFinished[count - 1]?.resolve()
      );
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(error instanceof Error ? error.message : 'Fixture failed.');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture address unavailable.');

  return {
    server: {
      name: 'notification',
      transport: 'HTTP' as const,
      url: `http://127.0.0.1:${address.port}/mcp`
    },
    listCount: () => listCount,
    waitForList: (count: number) => listStarted[count - 1]!.promise,
    waitForListResponse: (count: number) => listFinished[count - 1]!.promise,
    waitForAbortedList: () => abortedList.promise,
    waitForSseReconnect: () => secondSseGet.promise,
    endSse: () => sseResponse!.end('retry: 0\n\n'),
    resumeSse: () => {
      releaseReconnect.resolve();
      return sseReconnected.promise;
    },
    notify,
    releaseList: (count: number) => gates.get(count)?.resolve(),
    close: async () => {
      releaseReconnect.resolve();
      for (const gate of gates.values()) gate.resolve();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

async function temporaryDirectory() {
  return mkdtemp(join(tmpdir(), 'mar-mcp-notification-'));
}

describe('MCP catalog notifications', () => {
  it('refreshes at the first execution boundary if the notification stream already ended', async () => {
    const cwd = await temporaryDirectory();
    const f = await fixture({ initialNotification: true });
    let pool: MarAgentMcpClientPool | undefined;
    try {
      pool = await MarAgentMcpClientPool.connect([f.server], cwd);
      await vi.waitFor(() =>
        expect(pool!.catalog().tools[0]?.definition.description).toBe('Catalog generation 2')
      );
      f.endSse();
      await f.waitForSseReconnect();

      await pool.refreshForExecution();
      expect(f.listCount()).toBe(3);
      expect(pool.catalog().tools[0]?.definition.description).toBe('Catalog generation 3');
    } finally {
      await pool?.close();
      await f.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('reuses a clean HTTP catalog only until continuity of the notification stream is lost', async () => {
    const cwd = await temporaryDirectory();
    const f = await fixture({ initialNotification: true });
    let pool: MarAgentMcpClientPool | undefined;
    try {
      pool = await MarAgentMcpClientPool.connect([f.server], cwd);
      await pool.refreshForExecution();
      const clean = pool.catalog();
      expect(clean.tools[0]?.definition.description).toBe('Catalog generation 2');
      await pool.refreshForExecution();
      expect(f.listCount()).toBe(2);
      expect(pool.catalog()).toBe(clean);

      f.endSse();
      await f.waitForSseReconnect();
      // The graceful EOF invalidates coverage before the next stream is available.
      await pool.refreshForExecution();
      expect(f.listCount()).toBe(3);
      expect(pool.catalog().tools[0]?.definition.description).toBe('Catalog generation 3');
      await f.resumeSse();
      await f.notify();
      await f.waitForList(4);
      await pool.refreshForExecution();
      expect(pool.catalog().tools[0]?.definition.description).toBe('Catalog generation 4');
      await pool.refreshForExecution();
      expect(f.listCount()).toBe(4);
    } finally {
      await pool?.close();
      await f.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.each([{ sse: false }, { listChanged: false, initialNotification: true }])(
    'reuses warm HTTP catalogs within the bounded no-notification interval: %j',
    async (options) => {
      const cwd = await temporaryDirectory();
      const f = await fixture(options);
      let pool: MarAgentMcpClientPool | undefined;
      try {
        pool = await MarAgentMcpClientPool.connect([f.server], cwd);
        await pool.refreshForExecution();
        const initialCount = f.listCount();
        if (options.sse === false) expect(initialCount).toBe(1);
        await pool.refreshForExecution();
        expect(f.listCount()).toBe(initialCount);
        const future = Date.now() + 31_000;
        const clock = vi.spyOn(Date, 'now').mockReturnValue(future);
        try {
          await pool.refreshForExecution();
        } finally {
          clock.mockRestore();
        }
        expect(f.listCount()).toBe(initialCount + 1);
        expect(pool.catalog().tools[0]?.definition.description).toBe(
          `Catalog generation ${initialCount + 1}`
        );
      } finally {
        await pool?.close();
        await f.close();
        await rm(cwd, { recursive: true, force: true });
      }
    }
  );

  it('waits for an in-flight initial refresh at the first execution boundary', async () => {
    const cwd = await temporaryDirectory();
    const f = await fixture({ initialNotification: true, heldLists: [2] });
    let pool: MarAgentMcpClientPool | undefined;
    try {
      pool = await MarAgentMcpClientPool.connect([f.server], cwd);
      await f.waitForList(2);
      let settled = false;
      const boundary = pool.refreshForExecution().then(() => {
        settled = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      f.releaseList(2);
      await boundary;
      expect(pool.catalog().tools[0]?.definition.description).toBe('Catalog generation 2');
    } finally {
      await pool?.close();
      await f.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.each([true, false])(
    'unblocks the execution after one catalog publication despite further notifications (cold: %s)',
    async (initialNotification) => {
      const cwd = await temporaryDirectory();
      const f = await fixture({ initialNotification, heldLists: [2, 3, 4] });
      let pool: MarAgentMcpClientPool | undefined;
      try {
        pool = await MarAgentMcpClientPool.connect([f.server], cwd);
        if (!initialNotification) {
          await pool.refreshForExecution();
          await f.notify();
        }
        await f.waitForList(2);
        let generationAtBoundary: string | undefined;
        const boundary = pool.refreshForExecution().then(() => {
          generationAtBoundary = pool!.catalog().tools[0]?.definition.description;
        });
        await f.waitForList(2);
        expect(generationAtBoundary).toBeUndefined();
        await f.notify();
        f.releaseList(2);

        await f.waitForList(3);
        await f.notify();
        // The second sweep is still held, but the startup barrier must already release.
        await vi.waitFor(() => expect(generationAtBoundary).toBe('Catalog generation 2'));
        await boundary;
        f.releaseList(3);
        await f.waitForList(4);
        expect(pool.catalog().tools[0]?.definition.description).toBe('Catalog generation 3');
        f.releaseList(4);
        await vi.waitFor(() =>
          expect(pool!.catalog().tools[0]?.definition.description).toBe('Catalog generation 4')
        );
        expect(f.listCount()).toBe(4);
      } finally {
        await pool?.close();
        await f.close();
        await rm(cwd, { recursive: true, force: true });
      }
    }
  );

  it('catches initial and follow-up notifications, merges an in-flight burst, and converges', async () => {
    const cwd = await temporaryDirectory();
    const f = await fixture({ initialNotification: true, heldLists: [2, 3] });
    let pool: MarAgentMcpClientPool | undefined;
    try {
      pool = await MarAgentMcpClientPool.connect([f.server], cwd);
      await f.waitForList(2);
      await f.notify();
      await f.notify();
      f.releaseList(2);

      await f.waitForList(3);
      await f.notify();
      f.releaseList(3);

      await f.waitForList(4);
      await vi.waitFor(() =>
        expect(pool!.catalog().tools[0]?.definition.description).toBe('Catalog generation 4')
      );
      expect(f.listCount()).toBe(4);
    } finally {
      await pool?.close();
      await f.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('cancels only the waiting execution and aborts the detached follow-up on pool close', async () => {
    const cwd = await temporaryDirectory();
    const f = await fixture({ heldLists: [2, 3] });
    let pool: MarAgentMcpClientPool | undefined;
    try {
      pool = await MarAgentMcpClientPool.connect([f.server], cwd);
      await pool.refreshForExecution();
      await f.notify();
      await f.waitForList(2);
      const controller = new AbortController();
      const reason = new Error('Execution stopped');
      const cancelled = expect(pool.refreshForExecution(controller.signal)).rejects.toBe(reason);
      let settled = false;
      const remaining = pool.refreshForExecution().then(() => {
        settled = true;
      });
      await f.waitForList(2);
      controller.abort(reason);
      await cancelled;
      await f.notify();
      f.releaseList(2);
      await f.waitForList(3);
      await vi.waitFor(() => expect(settled).toBe(true));
      await remaining;
      expect(pool.catalog().tools[0]?.definition.description).toBe('Catalog generation 2');

      await pool.close();
      await f.waitForAbortedList();
      expect(f.listCount()).toBe(3);
      expect(pool.catalog()).toMatchObject({ servers: [], tools: [] });
    } finally {
      await pool?.close();
      await f.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('retains the last good catalog during retry backoff and refreshes after it expires', async () => {
    const cwd = await temporaryDirectory();
    const f = await fixture({ heldLists: [2], failedLists: [2] });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let pool: MarAgentMcpClientPool | undefined;
    try {
      pool = await MarAgentMcpClientPool.connect([f.server], cwd);
      const before = pool.catalog();
      await f.notify();
      await f.waitForList(2);
      await f.notify();
      f.releaseList(2);
      await f.waitForListResponse(2);
      await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));

      await f.notify();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(f.listCount()).toBe(2);
      expect(pool.catalog()).toEqual(before);

      clock.mockImplementation(() => now + MCP_CATALOG_LIMITS.retryMs + 1);
      await f.notify();
      await f.waitForList(3);
      await vi.waitFor(() =>
        expect(pool!.catalog().tools[0]?.definition.description).toBe('Catalog generation 3')
      );
      expect(f.listCount()).toBe(3);
    } finally {
      clock.mockRestore();
      await pool?.close();
      await f.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('aborts a pending refresh and closes its HTTP response when the pool closes', async () => {
    const cwd = await temporaryDirectory();
    const f = await fixture({ heldLists: [2] });
    let pool: MarAgentMcpClientPool | undefined;
    try {
      pool = await MarAgentMcpClientPool.connect([f.server], cwd);
      await f.notify();
      await f.waitForList(2);
      await pool.close();
      await f.waitForAbortedList();
      expect(f.listCount()).toBe(2);
      expect(pool.catalog()).toMatchObject({ servers: [], tools: [] });
    } finally {
      await pool?.close();
      await f.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
