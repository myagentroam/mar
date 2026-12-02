import { NODE_MCP, NODE_MCP_VERSION } from '../mcp/naming.js';
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  agentNotificationLabelSchema,
  notificationMessageMaxLength,
  notificationTitleMaxLength,
  notificationTitlePattern
} from '@myagentroam/protocol';
import { z } from 'zod';

const endpoint = process.env['MAR_NOTIFICATION_MCP_ENDPOINT'];
const token = process.env['MAR_NOTIFICATION_MCP_TOKEN'];
if (endpoint === undefined || token === undefined)
  throw new Error('NOTIFICATION_CAPABILITY_INVALID');

const server = new McpServer({ name: NODE_MCP.notification.name, version: NODE_MCP_VERSION });
server.registerTool(
  NODE_MCP.notification.tools.send,
  {
    description:
      'Submit a workbench notification to the initiating account. On Servers that support labels, optionally label it review_requested or urgent. The Server applies that account’s offline notification preferences. The response only confirms in-app submission, not external delivery. Do not include secrets or retry after an uncertain submission.',
    inputSchema: z.strictObject({
      title: z.string().max(notificationTitleMaxLength).regex(notificationTitlePattern).optional(),
      message: z.string().min(1).max(notificationMessageMaxLength),
      label: z.enum(agentNotificationLabelSchema.options).optional()
    })
  },
  async (args) => {
    const value = await request({ ...args, callId: randomUUID() });
    return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
  }
);
await server.connect(new StdioServerTransport());

function request(args: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint!);
    socket.setTimeout(35_000, () => socket.destroy(new Error('NOTIFICATION_SUBMISSION_UNCERTAIN')));
    let body = '';
    socket.setEncoding('utf8');
    socket.once('connect', () =>
      socket.write(
        `${JSON.stringify({ token, tool: NODE_MCP.notification.tools.send, arguments: args })}\n`
      )
    );
    socket.on('data', (chunk) => {
      body += chunk;
      if (body.length > 16_000) socket.destroy(new Error('NOTIFICATION_RESPONSE_INVALID'));
    });
    socket.once('error', reject);
    socket.once('end', () => {
      try {
        if (body.length === 0) throw new Error('NOTIFICATION_SUBMISSION_UNCERTAIN');
        const payload = JSON.parse(body) as { readonly result?: unknown; readonly error?: string };
        if (payload.error === 'NOTIFICATION_LABEL_UNSUPPORTED')
          reject(
            new Error(
              'NOTIFICATION_LABEL_UNSUPPORTED: This Server does not support notification labels. Nothing was submitted.'
            )
          );
        else if (payload.error !== undefined) reject(new Error(payload.error));
        else resolve(payload.result);
      } catch (error) {
        reject(
          error instanceof Error && error.message === 'NOTIFICATION_SUBMISSION_UNCERTAIN'
            ? error
            : new Error('NOTIFICATION_RESPONSE_INVALID')
        );
      }
    });
  });
}
