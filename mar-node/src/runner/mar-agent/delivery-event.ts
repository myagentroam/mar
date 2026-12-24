import { AgentError } from '@myagentroam/agent';
import { LocalMcpClient } from '@myagentroam/agent/host/mcp';
import { fileDeliverySchema } from '@myagentroam/protocol';
import { isPlainRecord } from '../../util/records.js';
import { NODE_DELIVERY_TOOL_NAME } from '../../mcp/naming.js';

/** The SDK omits public extension data above 8 KiB. Fail before acknowledging an invisible delivery. */
export function deliveryEventData(value: unknown) {
  const receipt = fileDeliverySchema.safeParse(value);
  if (!receipt.success || Buffer.byteLength(JSON.stringify({ delivered: receipt.data })) > 8 * 1024)
    throw new AgentError(
      'MAR_AGENT_TOOL_INPUT_INVALID',
      'Cannot display this file as a card. Use a Markdown link instead.'
    );
  return { delivered: receipt.data };
}

/** Only the built-in delivery receipt is public. Never forward arbitrary MCP data to the timeline. */
export class ExecutionMcpClient extends LocalMcpClient {
  override async call(
    ...args: Parameters<LocalMcpClient['call']>
  ): ReturnType<LocalMcpClient['call']> {
    const result = await super.call(...args);
    if (args[0].name !== NODE_DELIVERY_TOOL_NAME) return result;
    return {
      ...result,
      eventData: deliveryEventData(isPlainRecord(result.data) ? result.data.delivered : undefined)
    };
  }
}
