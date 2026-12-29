import { goalModelResult } from '../../service/builtin-tool-results.js';
import { isPlainRecord } from '../../util/records.js';
import { AgentError } from '@myagentroam/agent';
import type { LocalAgentExecutionExtensions } from '@myagentroam/agent/host';
import type { ConversationRuntimeRunInput } from '../../hosting/runtime-contracts.js';
import { NODE_MCP } from '../../mcp/naming.js';

/** Hosted sessions expose only the two callbacks bound to this execution. */
export function conversationGoalTools(
  sessionId: string,
  goal: NonNullable<ConversationRuntimeRunInput['goal']>
): LocalAgentExecutionExtensions {
  const names = NODE_MCP.goal.tools;
  return {
    isToolAvailable: (_, ctx) => ctx.sessionId === sessionId,
    tools: [
      {
        name: names.get,
        description: 'Read the current Goal, status and turn count.',
        allowedCallers: ['direct', 'programmatic'],
        parallelSafety: 'safe',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
      },
      {
        name: names.update,
        description: 'Mark the current Goal completed or blocked.',
        allowedCallers: ['direct', 'programmatic'],
        inputSchema: {
          type: 'object',
          properties: { status: { type: 'string', enum: ['completed', 'blocked'] } },
          required: ['status'],
          additionalProperties: false
        }
      }
    ],
    executeTool: async (call, ctx) => {
      ctx.signal.throwIfAborted();
      let data: unknown;
      if (call.name === names.get) data = goal.get();
      else {
        const status = isPlainRecord(call.arguments) ? call.arguments.status : undefined;
        if (status !== 'completed' && status !== 'blocked')
          throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Invalid Goal status.');
        data = goal.update(status);
      }
      const visible = goalModelResult(data);
      return { content: JSON.stringify(visible), data: visible };
    }
  };
}
