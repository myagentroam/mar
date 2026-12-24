import { deliveryEventData } from '../../src/runner/mar-agent/delivery-event.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { callBuiltinMcp, connectBuiltinMcp } from '../support/builtin-mcp.js';
import type { NotificationChannelsRequest } from '@myagentroam/protocol';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { describe, expect, it, vi } from 'vitest';
import { NodeRuntimeState } from '../../src/runtime-state.js';
import { MarMcpBridge, resolveMarCapability } from '../../src/service/mar-mcp-bridge.js';

function invoke(
  endpoint: string,
  token: string,
  args: Record<string, unknown>,
  tool = 'send_notification'
) {
  // Some test calls used an IPC-only call identifier; HTTP now derives one at the service boundary.
  const { callId: _callId, ...input } = args;
  return callBuiltinMcp(endpoint, token, tool, input);
}

describe('notification MCP capability', () => {
  it('delivers only workspace files and rechecks the execution without requiring notifications', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-deliver-'));
    let active = true;
    const bridge = new MarMcpBridge(
      (c) => (active ? c : undefined),
      { supported: () => false, send: vi.fn() },
      () => root
    );
    try {
      await writeFile(join(root, 'report.html'), 'private');
      await writeFile(join(root, 'source.ts'), 'code');
      const server = await bridge.prepare({
        executionId: 'run',
        sessionId: 'session',
        workspaceId: 'workspace',
        userId: 1,
        source: 'MANUAL'
      });
      const deliver = (path: string) =>
        invoke(
          server.url!,
          server.headers!['Authorization']!,
          { path, title: 'Report' },
          'deliver'
        );
      for (const path of ['./report.html', join(root, 'report.html')])
        expect(await deliver(path)).toEqual({
          result: { delivered: { path: 'report.html', title: 'Report' } }
        });
      for (const path of [
        'notes.md',
        'README.markdown',
        'script.js',
        'bundle.zip',
        'source.ts',
        '../other.html',
        'missing.html',
        'https://other.test/index.html'
      ])
        expect(await deliver(path)).toHaveProperty('error');
      active = false;
      expect(await deliver('report.html')).toHaveProperty('error');
    } finally {
      await bridge.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('exposes notification and delivery tools through Streamable HTTP with a fixed initiating user', async () => {
    const channels = vi.fn(async (request: NotificationChannelsRequest) => ({
      callId: request.callId,
      submitted: true as const
    }));
    let active = true;
    const server = new MarMcpBridge((capability) => (active ? capability : undefined), {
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
        name: 'mar',
        origin: 'BUILTIN',
        lifecycle: 'EXECUTION',
        transport: 'HTTP',
        allowedToolCallers: {
          send_notification: ['direct', 'programmatic'],
          deliver: ['direct', 'programmatic']
        }
      });
      const endpoint = executionServer.url!;
      const token = executionServer.headers!['Authorization']!;
      client = await connectBuiltinMcp(endpoint, token);
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toEqual(['send_notification', 'deliver']);
      const delivery = tools.tools.find((t) => t.name === 'deliver')!;
      expect(delivery.description).toContain('Markdown link');
      expect(delivery.description).toContain('in a card below your final reply');
      expect(delivery.inputSchema.required).toEqual(['path']);
      expect(Object.keys(delivery.inputSchema.properties ?? {})).toEqual(['path', 'title']);
      expect(await invoke(endpoint, token, { path: 'results.zip' }, 'deliver')).toMatchObject({
        error: expect.stringContaining('Markdown link')
      });
      expect(
        await invoke(endpoint, token, { message: 'Legacy' }, 'send_email_notification')
      ).toEqual({ error: expect.stringContaining('not found') });
      const notification = tools.tools.find((tool) => tool.name === 'send_notification')!;
      expect(notification.description).toContain(
        'Send a notification only when the user explicitly requests one or when their timely attention or action is needed.'
      );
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
      expect(accepted).toMatchObject({
        content: [{ type: 'text', text: '{"submitted":true}' }],
        structuredContent: { submitted: true }
      });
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
          error: expect.stringContaining('Input validation error')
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
      ).toEqual({ error: expect.stringContaining('Input validation error') });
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
    const server = new MarMcpBridge((capability) => capability, {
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
          executionServer.url!,
          executionServer.headers!['Authorization']!,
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
      const server = new MarMcpBridge((capability) => (active ? capability : undefined), {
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
        const endpoint = executionServer.url!;
        const token = executionServer.headers!['Authorization']!;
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
        expect((await fetch(endpoint, { method: 'POST', body: '{}' })).status).toBe(401);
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
    const server = new MarMcpBridge((capability) => resolveMarCapability(runtime, capability), {
      supported: () => true,
      send
    });
    try {
      const executionServer = await server.prepare({
        executionId: execution.id,
        sessionId: session.id,
        workspaceId: session.workspaceId,
        userId: 7,
        source: 'MANUAL'
      });
      const endpoint = executionServer.url!;
      const token = executionServer.headers!['Authorization']!;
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
    const server = new MarMcpBridge((capability) => capability, {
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
        await invoke(executionServer.url!, executionServer.headers!['Authorization']!, {
          message: '\u0001'.repeat(4_000)
        })
      ).toEqual({ result: { submitted: true } });
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ message: '\u0001'.repeat(4_000) })
      );
      expect(
        await invoke(executionServer.url!, executionServer.headers!['Authorization']!, {
          title: 'Second',
          message: 'Again'
        })
      ).toEqual({ result: { submitted: true } });
      expect(send).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: 'Second', message: 'Again' })
      );
    } finally {
      await server.close();
    }
  });
});

it('limits the public delivery receipt by serialized bytes, not display characters', () => {
  const file = { path: 'a'.repeat(4092) + '.pdf' };
  expect(deliveryEventData({ ...file, private: 'not public' })).toEqual({ delivered: file });
  const overhead = Buffer.byteLength(JSON.stringify({ delivered: { path: '.pdf' } }));
  const length = 8192 - overhead;
  const path = '文'.repeat(Math.floor(length / 3)) + 'a'.repeat(length % 3) + '.pdf';
  expect(deliveryEventData({ path })).toEqual({ delivered: { path } });
  expect(() => deliveryEventData({ path: 'a' + path })).toThrow('Markdown link');
});
