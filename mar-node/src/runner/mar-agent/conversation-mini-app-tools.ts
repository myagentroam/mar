import { miniAppSkill, miniAppReferences } from './mini-app-skill.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { AgentError } from '@myagentroam/agent';
import type { LocalAgentExecutionExtensions } from '@myagentroam/agent/host';
import { miniAppCommandSchema, miniAppArtifactSchema } from '@myagentroam/protocol';

import type { MiniAppInvoke } from '../../hosting/runtime-contracts.js';
// Only recovery pointers may leave the tool; transport correlation stays private.
const revisionConflict = z.object({ currentRevision: z.number().int().nonnegative().safe() });
const snapshotConflict = z.object({
  draftSnapshotId: z.string().uuid(),
  publishedSnapshotId: z.string().uuid().nullable()
});
function projectConflict(error: unknown): never {
  if (!(error instanceof AgentError)) throw error;
  const schema =
    error.code === 'REVISION_CONFLICT'
      ? revisionConflict
      : error.code === 'APP_CONFLICT'
        ? snapshotConflict
        : undefined;
  const result = schema?.safeParse(error.details);
  if (!result?.success) throw error;
  throw new AgentError(error.code, error.publicMessage, {
    details: error.details!,
    retryable: error.retryable,
    publicToolData: result.data
  });
}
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
      const data = await invoke(command, creationId, ctx.signal).catch(projectConflict);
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
