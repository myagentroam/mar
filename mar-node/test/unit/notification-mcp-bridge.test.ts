import { connect } from 'node:net';
import type { NotificationChannelsRequest } from '@myagentroam/protocol';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it, vi } from 'vitest';
import { NodeRuntimeState } from '../../src/runtime-state.js';
import {
  NotificationMcpBridge,
  resolveNotificationCapability
} from '../../src/service/notification-mcp-bridge.js';

function invoke(endpoint: string, token: string, args: object, tool = 'send_notification') {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const socket = connect(endpoint);
    let body = '';
    socket.setEncoding('utf8');
    socket.once('connect', () =>
      socket.write(
        `${JSON.stringify({ token, tool, arguments: { ...args, callId: '8e1668db-88e7-4a28-9ccd-cda8814a4e73' } })}\n`
      )
    );
    socket.on('data', (chunk) => (body += chunk));
    socket.once('error', reject);
    socket.once('end', () => {
      try {
        resolve(JSON.parse(body) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
  });
}

describe('notification MCP capability', () => {
  it('exposes only the unified notification tool through real stdio with a fixed initiating user', async () => {
    const channels = vi.fn(async (request: NotificationChannelsRequest) => ({
      callId: request.callId,
      submitted: true as const
    }));
    let active = true;
    const server = new NotificationMcpBridge((capability) => (active ? capability : undefined), {
      supported: () => true,
      send: channels
    });
    let client: Client | undefined;
    try {
      const executionServer = await server.prepare({
        executionId: 'run-1',
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        userId: 7,
        source: 'SCHEDULED'
      });
      expect(executionServer).toMatchObject({
        name: 'mar_notification',
        origin: 'BUILTIN',
        lifecycle: 'EXECUTION',
        transport: 'STDIO',
        command: process.execPath,
        allowedToolCallers: {
          send_notification: ['direct', 'programmatic']
        }
      });
      const endpoint = executionServer.environment!.MAR_NOTIFICATION_MCP_ENDPOINT!;
      const token = executionServer.environment!.MAR_NOTIFICATION_MCP_TOKEN!;
      client = new Client({ name: 'notification-test', version: '1.0.0' });
      await client.connect(
        new StdioClientTransport({
          command: executionServer.command!,
          args: [...(executionServer.args ?? [])],
          env: {
            ...Object.fromEntries(
              Object.entries(process.env).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string'
              )
            ),
            ...executionServer.environment
          }
        })
      );
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual(['send_notification']);
      expect(
        await invoke(endpoint, token, { message: 'Legacy' }, 'send_email_notification')
      ).toEqual({ error: 'NOTIFICATION_TOOL_INVALID' });
      const notification = tools.tools.find((tool) => tool.name === 'send_notification')!;
      expect(Object.keys(notification.inputSchema.properties ?? {}).sort()).toEqual([
        'label',
        'message',
        'title'
      ]);
      expect(notification.inputSchema.required).toEqual(['message']);
      const accepted = await client.callTool({
        name: 'send_notification',
        arguments: { message: 'Done', label: 'urgent' }
      });
      expect(accepted).toMatchObject({ content: [{ type: 'text', text: '{"submitted":true}' }] });
      expect(channels).toHaveBeenLastCalledWith(
        expect.objectContaining({
          userId: 7,
          source: 'SCHEDULED',
          eventType: 'notification',
          kind: 'AGENT_MESSAGE',
          label: 'urgent'
        })
      );
      for (const args of [
        { label: 'other' },
        { channels: ['email'] },
        { recipientEmail: 'other@example.test' },
        { templateId: 'notification-en-US' }
      ]) {
        expect(await invoke(endpoint, token, { ...args, message: 'Bad' })).toEqual({
          error: 'NOTIFICATION_INPUT_INVALID'
        });
        expect(
          (
            await client.callTool({
              name: 'send_notification',
              arguments: { ...args, message: 'Bad' }
            })
          ).isError
        ).toBe(true);
      }
      expect(channels).toHaveBeenCalledOnce();
      expect(
        await invoke(endpoint, token, { userId: 99, message: 'Bad' }, 'send_notification')
      ).toEqual({ error: 'NOTIFICATION_INPUT_INVALID' });
      active = false;
      const late = await client.callTool({
        name: 'send_notification',
        arguments: { message: 'Too late' }
      });
      expect(late.isError).toBe(true);
    } finally {
      await client?.close();
      await server.close();
    }
  });

  it('does not enable the tool when the Server has not negotiated support', async () => {
    const server = new NotificationMcpBridge((capability) => capability, {
      supported: () => false,
      send: async () => {
        throw new Error('UNEXPECTED_SUBMISSION');
      }
    });
    try {
      const executionServer = await server.prepare({
        executionId: 'run-1',
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        userId: 7,
        source: 'MANUAL'
      });
      expect(
        await invoke(
          executionServer.environment!.MAR_NOTIFICATION_MCP_ENDPOINT!,
          executionServer.environment!.MAR_NOTIFICATION_MCP_TOKEN!,
          { message: 'Done' },
          'send_notification'
        )
      ).toEqual({ error: 'NOTIFICATION_UNSUPPORTED' });
    } finally {
      await server.close();
    }
  });
  it.each(['MANUAL', 'SCHEDULED'] as const)(
    'binds %s calls to the current execution, user and Workspace, then revokes them',
    async (source) => {
      let active = true;
      const send = vi.fn(async (request: NotificationChannelsRequest) => ({
        callId: request.callId,
        submitted: true as const
      }));
      const server = new NotificationMcpBridge((capability) => (active ? capability : undefined), {
        supported: () => true,
        send
      });
      try {
        const executionServer = await server.prepare({
          executionId: 'run-1',
          sessionId: 'session-1',
          workspaceId: 'workspace-1',
          userId: 7,
          source
        });
        const endpoint = executionServer.environment!.MAR_NOTIFICATION_MCP_ENDPOINT!;
        const token = executionServer.environment!.MAR_NOTIFICATION_MCP_TOKEN!;
        expect(
          await invoke(endpoint, token, {
            title: 'Build completed',
            message: 'Done'
          })
        ).toEqual({ result: { submitted: true } });
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: 7,
            workspaceId: 'workspace-1',
            sessionId: 'session-1',
            executionId: 'run-1',
            source,
            title: 'Build completed',
            message: 'Done'
          })
        );
        active = false;
        expect(
          await invoke(endpoint, token, {
            message: 'Again'
          })
        ).toEqual({
          error: 'NOTIFICATION_CAPABILITY_STALE'
        });
        expect(
          await invoke(endpoint, 'invalid', {
            message: 'Again'
          })
        ).toEqual({
          error: 'NOTIFICATION_CAPABILITY_INVALID'
        });
      } finally {
        await server.close();
      }
    }
  );

  it('keeps the current execution valid after bootstrap Session promotion and sends the native ID', async () => {
    const runtime = new NodeRuntimeState(
      () => 'node-1',
      (id) =>
        id === 'workspace-1'
          ? { id, path: '/workspace', kind: 'DIRECTORY', gitSummary: null }
          : undefined
    );
    const session = runtime.createAgentSession({
      workspaceId: 'workspace-1',
      runner: 'mar-agent',
      cwd: '/workspace'
    });
    const run = runtime.createMessageRun({
      sessionId: session.id,
      clientMessageId: 'message-1',
      content: 'Notify me',
      initiatedByUserId: 7
    }).run;
    const execution = runtime.createExecution(run.id);
    const send = vi.fn(async (request: NotificationChannelsRequest) => ({
      callId: request.callId,
      submitted: true as const
    }));
    const server = new NotificationMcpBridge(
      (capability) => resolveNotificationCapability(runtime, capability),
      { supported: () => true, send }
    );
    try {
      const executionServer = await server.prepare({
        executionId: execution.id,
        sessionId: session.id,
        workspaceId: session.workspaceId,
        userId: 7,
        source: 'MANUAL'
      });
      const endpoint = executionServer.environment!.MAR_NOTIFICATION_MCP_ENDPOINT!;
      const token = executionServer.environment!.MAR_NOTIFICATION_MCP_TOKEN!;
      runtime.promoteSessionIdentity(session.id, 'native-session-1');
      runtime.updateSessionMetadata({ sessionId: 'native-session-1', customTitle: 'Build review' });
      expect(
        await invoke(endpoint, token, {
          message: 'Done'
        })
      ).toEqual({ result: { submitted: true } });
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          executionId: execution.id,
          sessionId: 'native-session-1',
          sessionTitle: 'Build review',
          workspaceId: 'workspace-1',
          userId: 7
        })
      );
      runtime.finishRun(run.id, 'SUCCEEDED');
      expect(
        await invoke(endpoint, token, {
          message: 'Late'
        })
      ).toEqual({ error: 'NOTIFICATION_CAPABILITY_STALE' });
    } finally {
      await server.close();
    }
  });

  it('waits for the submission receipt before reporting success', async () => {
    const send = vi.fn(async (request: NotificationChannelsRequest) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { callId: request.callId, submitted: true as const };
    });
    const server = new NotificationMcpBridge((capability) => capability, {
      supported: () => true,
      send
    });
    try {
      const executionServer = await server.prepare({
        executionId: 'execution-1',
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        userId: 7,
        source: 'MANUAL'
      });
      expect(
        await invoke(
          executionServer.environment!.MAR_NOTIFICATION_MCP_ENDPOINT!,
          executionServer.environment!.MAR_NOTIFICATION_MCP_TOKEN!,
          { message: '\u0001'.repeat(4_000) }
        )
      ).toEqual({ result: { submitted: true } });
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ message: '\u0001'.repeat(4_000) })
      );
      expect(
        await invoke(
          executionServer.environment!.MAR_NOTIFICATION_MCP_ENDPOINT!,
          executionServer.environment!.MAR_NOTIFICATION_MCP_TOKEN!,
          { title: 'Second', message: 'Again' }
        )
      ).toEqual({ result: { submitted: true } });
      expect(send).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: 'Second', message: 'Again' })
      );
    } finally {
      await server.close();
    }
  });
});
