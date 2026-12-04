import { it, expect, vi } from 'vitest';
import { ScheduleMcpBridge } from '../../src/service/schedule-mcp-bridge.js';
import { connectBuiltinMcp } from '../support/builtin-mcp.js';

it('publishes standard schedule schemas and serializes calls without retrying failed writes', async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const invoke = vi.fn(async (_scope, tool: string) => {
    if (tool === 'update_scheduled_task') {
      entered.resolve();
      await finish.promise;
      throw new Error('SCHEDULE_NOT_FOUND');
    }
    return null;
  });
  const server = new ScheduleMcpBridge(async (claims) => claims.sessionId, invoke);
  const descriptor = await server.prepare({
    executionId: 'e',
    sessionId: 's',
    workspaceId: 'w',
    actorUserId: 1
  });
  const client = await connectBuiltinMcp(descriptor.url!, descriptor.headers!['Authorization']!);
  try {
    const { tools } = await client.listTools();
    const create = tools.find(({ name }) => name === 'create_scheduled_task')!;
    const update = tools.find(({ name }) => name === 'update_scheduled_task')!;
    expect(create.description).toContain('Once on a chosen date');
    expect(create.description).toContain('date is required');
    expect(update.description).toContain('triggers replaces the full schedule');
    expect(JSON.stringify(create.inputSchema)).not.toContain('groups');
    const first = client.callTool({
      name: update.name,
      arguments: { taskId: 'task', expectedRevision: 1, patch: { objective: 'missing' } }
    });
    await entered.promise;
    const next = client.callTool({ name: 'get_scheduled_task', arguments: { taskId: 'task' } });
    await client.ping();
    expect(invoke).toHaveBeenCalledTimes(1);
    finish.resolve();
    expect((await first).isError).toBe(true);
    expect((await next).isError).not.toBe(true);
    expect(invoke.mock.calls.map(([, tool]) => tool)).toEqual([update.name, 'get_scheduled_task']);
  } finally {
    finish.resolve();
    await client.close();
    await server.close();
  }
});
