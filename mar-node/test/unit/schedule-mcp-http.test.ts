import { it, expect, vi } from 'vitest';
import { conversationAutomationTools } from '../../src/runner/mar-agent/conversation-automation-tools.js';
import { ScheduleMcpBridge } from '../../src/service/schedule-mcp-bridge.js';
import { connectBuiltinMcp } from '../support/builtin-mcp.js';

function expectInlineClockTimes(schema: unknown, update: boolean) {
  const clock = { type: 'string', pattern: /^([01]\d|2[0-3]):[0-5]\d$/.source };
  const triggers = {
    items: {
      anyOf: expect.arrayContaining(
        ['once', 'daily', 'weekly', 'monthly'].map((kind) =>
          expect.objectContaining({
            properties: expect.objectContaining({
              kind: expect.objectContaining({ const: kind }),
              time: clock
            })
          })
        )
      )
    }
  };
  expect(schema).toMatchObject({
    properties: update ? { patch: { properties: { triggers } } } : { triggers }
  });
  expect(JSON.stringify(schema)).not.toContain('#/properties/');
}
it.each(['create_automation', 'update_automation'])(
  'inlines clock constraints in hosted %s',
  (name) => {
    const tools = conversationAutomationTools('s', async () => null).tools!;
    expectInlineClockTimes(
      tools.find((tool) => tool.name === name)!.inputSchema,
      name === 'update_automation'
    );
  }
);

it('publishes standard schedule schemas and serializes calls without retrying failed writes', async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const invoke = vi.fn(async (_scope, action: string) => {
    if (action === 'update') {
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
    const create = tools.find(({ name }) => name === 'create_automation')!;
    const update = tools.find(({ name }) => name === 'update_automation')!;
    expectInlineClockTimes(create.inputSchema, false);
    expectInlineClockTimes(update.inputSchema, true);
    expect(create.description).toContain('Once on a chosen date');
    expect(create.description).toContain('date is required');
    expect(update.description).toContain('triggers replaces the full schedule');
    expect(JSON.stringify(create.inputSchema)).not.toContain('groups');
    const first = client.callTool({
      name: update.name,
      arguments: { taskId: 'task', expectedRevision: 1, patch: { objective: 'missing' } }
    });
    await entered.promise;
    const next = client.callTool({ name: 'get_automation', arguments: { taskId: 'task' } });
    await client.ping();
    expect(invoke).toHaveBeenCalledTimes(1);
    finish.resolve();
    expect((await first).isError).toBe(true);
    expect((await next).isError).not.toBe(true);
    expect(invoke.mock.calls.map(([, action]) => action)).toEqual(['update', 'get']);
  } finally {
    finish.resolve();
    await client.close();
    await server.close();
  }
});
