import { miniAppSkill, miniAppReferences } from './mini-app-skill.js';
import { randomUUID } from 'node:crypto';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { AgentError } from '@myagentroam/agent';
import type { LocalAgentExecutionExtensions } from '@myagentroam/agent/host';
import { miniAppCommandSchema, miniAppArtifactSchema } from '@myagentroam/protocol';

import type { MiniAppInvoke } from '../../hosting/runtime-contracts.js';
const properties = Object.assign(
  {},
  ...miniAppCommandSchema.options.map(
    (schema) =>
      toJsonSchemaCompat(schema as unknown as Parameters<typeof toJsonSchemaCompat>[0]).properties
  ),
  {
    action: {
      type: 'string',
      enum: [...new Set(miniAppCommandSchema.options.map((schema) => schema.shape.action.value))]
    }
  }
);
/** A tool call is one creation attempt. Neither the actor nor a creation ID comes from model input. */
export function conversationMiniAppTools(
  sessionId: string,
  invoke: MiniAppInvoke
): LocalAgentExecutionExtensions {
  const attempts = new Map<string, string>();
  return {
    isToolAvailable: (_name, ctx) => ctx.sessionId === sessionId,
    skills: [miniAppSkill, ...miniAppReferences],
    tools: [
      {
        name: 'app',
        parallelSafety: 'serial',
        allowedCallers: ['direct', 'programmatic'],
        description:
          'Develop Mini Apps in this Chat (load mini-app-dev). For a callback requested by this execution use callback with deliveryId, status success or failed, optional data and error. list, read (appId, optional snapshotId), save all files (path, content, optional encoding utf8/base64). Omit appId only to create; updates require expectedDraftSnapshotId. Preview with appId and snapshotId, never disclose preview credentials. Publish only on request with snapshotId and expectedPublishedSnapshotId (null if unpublished). data.get/list/set/delete use appId; writes require ifRevision from a read.',
        inputSchema: {
          type: 'object',
          properties,
          required: ['action'],
          additionalProperties: false
        }
      }
    ],
    executeTool: async (call, ctx) => {
      ctx.signal.throwIfAborted();
      const parsed = miniAppCommandSchema.safeParse(call.arguments);
      if (ctx.sessionId !== sessionId || call.name !== 'app' || !parsed.success)
        throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Invalid Mini App command.');
      const command = parsed.data;
      let creationId: string | undefined;
      if (command.action === 'save' && !('appId' in command)) {
        const key = JSON.stringify([ctx.executionId, call.callId ?? randomUUID()]);
        creationId = attempts.get(key) ?? randomUUID();
        attempts.set(key, creationId);
      }
      const data = await invoke(command, creationId, ctx.signal);
      if (command.action === 'save' || command.action === 'publish') {
        const artifact = miniAppArtifactSchema.parse(data);
        return { content: JSON.stringify(data), data, eventData: { artifact } };
      }
      if (command.action === 'preview') {
        const { url, ...reference } = data;
        return { content: JSON.stringify(reference), data, eventData: reference };
      }
      return { content: JSON.stringify(data), data };
    }
  };
}
