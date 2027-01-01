import { goalModelResult, goalToolDescriptions } from '../../service/builtin-tool-results.js';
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
        description: goalToolDescriptions.get,
        allowedCallers: ['direct', 'programmatic'],
        parallelSafety: 'safe',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
      },
      {
        name: names.update,
        description: goalToolDescriptions.update,
        allowedCallers: ['direct', 'programmatic'],
        inputSchema: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['completed', 'blocked'] },
            newBlocker: { type: 'boolean', description: goalToolDescriptions.newBlocker }
          },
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
        const { status, newBlocker } = isPlainRecord(call.arguments) ? call.arguments : {};
        if (status !== 'completed' && status !== 'blocked')
          throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Invalid Goal status.');
        if (newBlocker !== undefined && typeof newBlocker !== 'boolean')
          throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Invalid newBlocker flag.');
        data = goal.update(status, newBlocker);
      }
      const visible = goalModelResult(data, call.name === names.get ? 'get' : 'update');
      return { content: JSON.stringify(visible), data: visible };
    }
  };
}
