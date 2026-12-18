import { it, expect, vi } from 'vitest';
import { conversationAutomationTools } from '../../src/runner/mar-agent/conversation-automation-tools.js';
import { RunAuthorizationControl } from '../../src/service/run-authorization-control.js';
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
it('exposes one hosted automation tool with inline clock constraints for create and update', () => {
  const tools = conversationAutomationTools('s', async () => null).tools!;
  expect(tools.map((tool) => tool.name)).toEqual(['automation']);
  const schema = tools[0]!.inputSchema;
  expect(schema).toMatchObject({
    required: ['action'],
    properties: {
      action: {
        enum: expect.arrayContaining(['create', 'list', 'get', 'update', 'pause', 'resume', 'runs'])
      }
    }
  });
  expectInlineClockTimes(schema, false);
  expectInlineClockTimes(schema, true);
});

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

it.each(['offline', 'disconnect'])(
  'reports schedule creation through Workspace MCP without retrying: %s',
  async (mode) => {
    const sent: string[] = [];
    const control = new RunAuthorizationControl((envelope) => {
      sent.push(envelope.id);
      queueMicrotask(() => control.disconnected());
      return true;
    });
    if (mode === 'disconnect') control.connected();
    const server = new ScheduleMcpBridge(
      async (claims) => claims.sessionId,
      ({ sessionId, workspaceId, actorUserId }, action, payload, signal) =>
        control.invokeAutomationTool(
          {
            sessionId,
            workspaceId,
            userId: actorUserId,
            runner: 'mar-agent',
            command: { ...(payload as object), action }
          },
          signal
        )
    );
    const descriptor = await server.prepare({
      executionId: 'e',
      sessionId: 's',
      workspaceId: 'w',
      actorUserId: 1
    });
    const client = await connectBuiltinMcp(descriptor.url!, descriptor.headers!['Authorization']!);
    try {
      const result = await client.callTool({
        name: 'create_automation',
        arguments: {
          name: 'Morning',
          objective: 'Report',
          triggers: [{ kind: 'daily', time: '07:00' }]
        }
      });
      expect(result.isError).toBe(true);
      if (mode === 'offline') {
        expect(sent).toHaveLength(0);
        expect(result.content).toEqual([{ type: 'text', text: 'SCHEDULE_SERVER_UNAVAILABLE' }]);
        return;
      }
      expect(sent).toHaveLength(1);
      expect(JSON.stringify(result.content)).toContain('SCHEDULE_OUTCOME_UNKNOWN');
      expect(JSON.stringify(result.content)).toContain('List tasks');
      expect(JSON.stringify(result.content)).toContain(sent[0]);
    } finally {
      await client.close();
      await server.close();
      control.close();
    }
  }
);
