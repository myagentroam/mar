import { it, expect, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { NotificationChannelsRequest } from '@myagentroam/protocol';
import { NotificationMcpBridge } from '../../src/service/notification-mcp-bridge.js';
import { ClaudeCodeRunner } from '../../src/runner/claude-code-runner.js';
import { CodexRunner } from '../../src/runner/codex-runner.js';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import { OpenCodeRunner } from '../../src/runner/opencode-runner.js';
import { connectBuiltinMcp } from '../support/builtin-mcp.js';
import { BuiltinMcpEndpoint, mcpResult } from '../../src/mcp/builtin-endpoint.js';

it('registers tools once and isolates overlapping requests with the same client RPC id', async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const register = vi.fn((server: McpServer, context: () => { claims: { actor: string } }) => {
    server.registerTool('read_actor', {}, async () => {
      if (context().claims.actor === 'first') {
        entered.resolve();
        await finish.promise;
      }
      return mcpResult(context().claims.actor);
    });
  });
  const endpoint = new BuiltinMcpEndpoint({
    name: 'test_service',
    callers: { read_actor: ['direct'] },
    verify: (token) => (typeof token === 'string' ? { actor: token } : undefined),
    register
  });
  const send = async (token: string) => {
    const descriptor = await endpoint.descriptor(token);
    const response = await fetch(descriptor.url!, {
      method: 'POST',
      headers: {
        ...descriptor.headers,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read_actor' }
      })
    });
    return response.json();
  };
  const first = send('first');
  try {
    await Promise.race([
      entered.promise,
      first.then(() => {
        throw new Error('Call did not enter the tool');
      })
    ]);
    expect(await send('second')).toMatchObject({ id: 1, result: mcpResult('second') });
    finish.resolve();
    expect(await first).toMatchObject({ id: 1, result: mcpResult('first') });
    expect(register).toHaveBeenCalledTimes(1);
  } finally {
    finish.resolve();
    await endpoint.close();
    await first.catch(() => undefined);
  }
});

it('reuses one standard MCP endpoint but never reuses execution authority', async () => {
  let current = 'one';
  const send = vi.fn(async ({ callId }: NotificationChannelsRequest) => ({
    callId,
    submitted: true as const
  }));
  const server = new NotificationMcpBridge(
    (claims) => (claims.executionId === current ? claims : undefined),
    {
      supported: () => true,
      send
    }
  );
  const base = { sessionId: 's', workspaceId: 'w', userId: 1, source: 'MANUAL' as const };
  try {
    const first = await server.prepare({ ...base, executionId: 'one' });
    const second = await server.prepare({ ...base, executionId: 'two', userId: 2 });
    expect(first.url).toBe(second.url);
    expect(first.headers).not.toEqual(second.headers);
    expect(new MarAgentRunner().mcpConfiguration([], {}, [first])).toEqual([first]);
    expect(new CodexRunner().mcpConfiguration([], {}, [first])).toEqual({
      mar_notification: { url: first.url, http_headers: first.headers }
    });
    expect(new ClaudeCodeRunner().mcpConfiguration([], {}, [first])).toEqual({
      mar_notification: { type: 'http', url: first.url, headers: first.headers }
    });
    expect(new OpenCodeRunner().mcpConfiguration([], {}, [first])).toEqual({
      mar_notification: { type: 'remote', url: first.url, headers: first.headers, oauth: false }
    });
    const a = await connectBuiltinMcp(first.url!, first.headers!['Authorization']!);
    const b = await connectBuiltinMcp(second.url!, second.headers!['Authorization']!);
    try {
      expect(await a.listTools()).toEqual(await b.listTools());
      const call = { name: 'send_notification', arguments: { message: 'fixture' } };
      expect((await a.callTool(call)).isError).not.toBe(true);
      expect((await b.callTool(call)).isError).toBe(true);
      current = 'two';
      expect((await a.callTool(call)).isError).toBe(true);
      expect((await b.callTool(call)).isError).not.toBe(true);
      expect(send.mock.calls.map(([input]) => input.userId)).toEqual([1, 2]);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  } finally {
    await server.close();
  }
});

it('rejects unauthenticated, malformed and oversized requests before dispatch', async () => {
  const resolve = vi.fn();
  const server = new NotificationMcpBridge(resolve, { supported: () => true, send: vi.fn() });
  const descriptor = await server.prepare({
    executionId: 'e',
    sessionId: 's',
    workspaceId: 'w',
    userId: 1,
    source: 'MANUAL'
  });
  const headers = {
    ...descriptor.headers,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream'
  };
  const post = (body: string, isAuthorized = true) =>
    fetch(descriptor.url!, { method: 'POST', headers: isAuthorized ? headers : {}, body });
  try {
    expect((await post('{}', false)).status).toBe(401);
    expect(
      (
        await fetch(descriptor.url!, {
          method: 'POST',
          headers: { ...headers, Origin: 'https://untrusted.example' },
          body: '{}'
        })
      ).status
    ).toBe(403);
    expect((await post('{')).status).toBe(400);
    expect((await post('x'.repeat(256_001))).status).toBe(413);
    expect(resolve).not.toHaveBeenCalled();
  } finally {
    await server.close();
  }
});
