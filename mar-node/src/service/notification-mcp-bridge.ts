import type { ResolvedMcpServer } from '../mcp/model.js';
import { NODE_MCP } from '../mcp/naming.js';
import { McpCapabilityToken } from '../mcp/capability-token.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  notificationInputSchema,
  notificationChannelsRequestSchema,
  notificationChannelsApiVersion,
  type NotificationChannelsRequest,
  type NotificationChannelsResult
} from '@myagentroam/protocol';
import type { NodeRuntimeState } from '../runtime-state.js';
import { sessionGroup } from '../session/session-presentation-service.js';

const capabilitySchema = z.object({
  executionId: z.string(),
  sessionId: z.string(),
  workspaceId: z.string(),
  userId: z.number().int().positive(),
  source: z.enum(['MANUAL', 'SCHEDULED'])
});

type Capability = z.infer<typeof capabilitySchema>;

interface CurrentCapability extends Capability {
  readonly sessionGroup?: import('@myagentroam/protocol').SessionGroup;
  readonly sessionTitle?: string;
}

// A valid title and message can expand to six JSON characters per UTF-16 code unit.
const maxRequestLength = 32_000;

/** Owns notification IPC and signed scope; live authorization belongs to Runtime and Server. */
export class NotificationMcpBridge {
  private readonly tokens = new McpCapabilityToken(NODE_MCP.notification.name, capabilitySchema);
  private readonly sockets = new Set<Socket>();
  private readonly endpoint =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\mar-notification-${process.pid}-${randomUUID()}`
      : join(tmpdir(), `mar-notification-${process.pid}-${randomUUID()}.sock`);
  private listening?: Promise<Server>;

  constructor(
    private readonly resolve: (capability: Capability) => CurrentCapability | undefined,
    private readonly channels: {
      readonly supported: () => boolean;
      readonly send: (input: NotificationChannelsRequest) => Promise<NotificationChannelsResult>;
    }
  ) {}

  async prepare(capability: Capability): Promise<ResolvedMcpServer> {
    await this.listen();
    const args = notificationMcpStdioArgs();
    const token = this.tokens.sign(capability);
    return {
      name: NODE_MCP.notification.name,
      origin: 'BUILTIN',
      lifecycle: 'EXECUTION',
      transport: 'STDIO',
      command: process.execPath,
      args,
      environment: {
        MAR_NOTIFICATION_MCP_ENDPOINT: this.endpoint,
        MAR_NOTIFICATION_MCP_TOKEN: token
      },
      allowedToolCallers: {
        [NODE_MCP.notification.tools.send]: ['direct', 'programmatic']
      }
    };
  }

  async close(): Promise<void> {
    if (this.listening === undefined) return;
    const server = await this.listening;
    const closed = new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error)))
    );
    for (const socket of this.sockets) socket.destroy();
    await closed;
    if (process.platform !== 'win32') await unlink(this.endpoint).catch(() => undefined);
  }

  private listen(): Promise<Server> {
    this.listening ??= new Promise((resolve, reject) => {
      const server = createServer((socket) => this.handle(socket));
      server.once('error', reject);
      server.listen(this.endpoint, () => resolve(server));
    });
    return this.listening;
  }

  private handle(socket: Socket): void {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    let body = '';
    let received = false;
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      if (received) return;
      body += chunk;
      if (body.length > maxRequestLength) {
        socket.destroy();
        return;
      }
      if (body.includes('\n')) {
        received = true;
        void this.respond(socket, body.slice(0, body.indexOf('\n')));
      }
    });
  }

  private async respond(socket: Socket, body: string): Promise<void> {
    try {
      const request = JSON.parse(body) as Record<string, unknown>;
      const capability = this.tokens.verify(request['token']);
      if (capability === undefined) throw new Error('NOTIFICATION_CAPABILITY_INVALID');
      const current = this.resolve(capability);
      if (current === undefined) throw new Error('NOTIFICATION_CAPABILITY_STALE');
      if (request['tool'] !== NODE_MCP.notification.tools.send)
        throw new Error('NOTIFICATION_TOOL_INVALID');
      if (!this.channels.supported()) throw new Error('NOTIFICATION_UNSUPPORTED');
      const args = request['arguments'] as Record<string, unknown>;
      if (args === null || typeof args !== 'object' || Array.isArray(args))
        throw new Error('NOTIFICATION_INPUT_INVALID');
      const { callId, ...input } = args;
      const parsed = notificationInputSchema.safeParse(input);
      if (!parsed.success) throw new Error('NOTIFICATION_INPUT_INVALID');
      const value = notificationChannelsRequestSchema.safeParse({
        ...parsed.data,
        ...current,
        callId,
        apiVersion: notificationChannelsApiVersion,
        eventType: 'notification',
        kind: 'AGENT_MESSAGE',
        occurredAt: Date.now(),
        sessionTitle: current.sessionTitle ?? current.sessionId
      });
      if (!value.success) throw new Error('NOTIFICATION_INPUT_INVALID');
      const result = await this.channels.send(value.data);
      socket.end(`${JSON.stringify({ result: { submitted: result.submitted } })}\n`);
    } catch (error) {
      const code =
        error instanceof Error && /^NOTIFICATION_[A-Z0-9_]+$/u.test(error.message)
          ? error.message
          : 'NOTIFICATION_SUBMISSION_UNCERTAIN';
      socket.end(`${JSON.stringify({ error: code })}\n`);
    }
  }
}

export function resolveNotificationCapability(
  runtime: Pick<NodeRuntimeState, 'resolveMcpExecution' | 'getAgentSession'>,
  capability: Capability
): CurrentCapability | undefined {
  const run = runtime.resolveMcpExecution(capability);
  const session = runtime.getAgentSession(capability.sessionId);
  if (
    run === undefined ||
    session === undefined ||
    (run.source === 'SCHEDULED' ? 'SCHEDULED' : 'MANUAL') !== capability.source
  )
    return undefined;
  return {
    ...capability,
    sessionId: session.id,
    sessionGroup: sessionGroup(session),
    sessionTitle: session.customTitle ?? session.runnerTitle ?? session.id
  };
}

function notificationMcpStdioArgs(): readonly string[] {
  const javascript = fileURLToPath(new URL('./notification-mcp-stdio.js', import.meta.url));
  if (existsSync(javascript)) return [javascript];
  const typescript = fileURLToPath(new URL('./notification-mcp-stdio.ts', import.meta.url));
  if (!existsSync(typescript)) throw new Error('NOTIFICATION_MCP_STDIO_ENTRY_UNAVAILABLE');
  return ['--import', import.meta.resolve('tsx'), typescript];
}
