import { deliverSkill } from './agent/skill.js';
import { AgentError } from '../error.js';
import { randomUUID } from 'node:crypto';
import { AGENT_TOOL_HANDLERS, BUILTIN_TOOL_DEFINITIONS } from './registry.js';
import { normalizeToolInput } from './input.js';
import type { ToolExecutionContext } from './contracts.js';
import type { ToolRuntimeContext } from './runtime-context.js';
import {
  liveOutputTruncation,
  publicInputPresentation,
  validateToolResult
} from './output-projection.js';
import { withToolResultExtensions } from './result-extensions.js';
import { viewResourceImage } from './local/view-image.js';

export async function executeRegisteredTool(
  name: string,
  arguments_: unknown,
  callId: string,
  context: ToolRuntimeContext,
  caller: import('./contracts.js').ToolCaller = 'direct',
  onData?: ToolExecutionContext['onStreamData']
) {
  return withToolResultExtensions(context.writeToolResultResource, async () => {
    if (context.invokeTool)
      return validateToolResult(
        await context.invokeTool({ name, arguments: arguments_, callId }, context, caller, onData)
      );
    return validateToolResult(
      await executeCapturedTool(
        AGENT_TOOL_HANDLERS.has(name) ? 'builtin' : name.startsWith('mcp__') ? 'mcp' : 'host',
        { name, arguments: arguments_, callId },
        context,
        onData
      )
    );
  });
}

/** Invoke an already captured source; names never reselect a different backend. */
export async function executeCapturedTool(
  kind: 'builtin' | 'host' | 'mcp',
  call: import('./contracts.js').ToolCall,
  context: ToolRuntimeContext,
  onStreamData?: ToolExecutionContext['onStreamData']
): Promise<import('./contracts.js').ToolExecutionResult> {
  const definition =
    kind === 'builtin'
      ? BUILTIN_TOOL_DEFINITIONS.find((tool) => tool.name === call.name)
      : undefined;
  if (definition)
    call = { ...call, arguments: normalizeToolInput(call.arguments, definition.inputSchema) };
  if (
    kind !== 'mcp' &&
    call.name === 'view_image' &&
    call.arguments !== null &&
    typeof call.arguments === 'object' &&
    'resourceId' in call.arguments &&
    call.arguments.resourceId != null
  ) {
    const store = context.imageStore;
    if (!store)
      throw new AgentError(
        'MAR_AGENT_TOOL_INPUT_INVALID',
        'Session image resources are unavailable.'
      );
    return viewResourceImage(
      call.arguments,
      (resourceId) => store.readResource(context.sessionId, resourceId),
      context.signal
    );
  }
  if (kind === 'builtin') {
    const handler = AGENT_TOOL_HANDLERS.get(call.name);
    if (handler) return handler(call.arguments, context, call.callId ?? randomUUID());
  }
  if (kind === 'mcp') {
    if (!context.host.callMcpTool)
      throw new AgentError('MAR_AGENT_MCP_FAILED', 'MCP execution is unavailable.');
    return context.host.callMcpTool(call, context.signal, {
      sessionId: context.sessionId,
      executionId: context.executionId,
      mode: context.mode,
      ...(context.parentCallId === undefined ? {} : { caller: 'programmatic' }),
      ...(context.expectedMcpTool ? { expectedTool: context.expectedMcpTool } : {})
    });
  }
  const { name, callId } = call;
  // A Host loader can select only its own captured entries, not supply arbitrary instructions.
  const canLoad =
    kind === 'host' &&
    [...context.skills.values()].some(
      (skill) => skill.source !== 'host' && skill.catalog?.loader === name
    );
  return context.host.executeTool(call, {
    ...(onStreamData ? { onStreamData } : {}),
    ...(canLoad ? { loadSkill: (key: string) => deliverSkill(context, key, name) } : {}),
    mode: context.mode,
    signal: context.signal,
    waitInterrupt: context.waitInterrupt,
    ...((name === 'run_command' || name === 'run_command_wait' || name === 'run_code_wait') &&
    callId !== undefined
      ? {
          onExecutionSource: ({
            inputPresentation,
            ...source
          }: import('./contracts.js').ExecutionSource) =>
            context.emit({
              type: 'tool.updated',
              toolName: name,
              callId,
              ...(context.parentCallId === undefined ? {} : { parentCallId: context.parentCallId }),
              data: {
                executionSource: { ...source, ...publicInputPresentation(inputPresentation) }
              }
            }),
          onOutput: (output: import('./contracts.js').ExecOutputSnapshot) =>
            context.emit({
              type: 'tool.output',
              toolName: name,
              callId,
              ...(context.parentCallId === undefined ? {} : { parentCallId: context.parentCallId }),
              ...(liveOutputTruncation(output)
                ? { outputTruncation: liveOutputTruncation(output)! }
                : {}),
              output
            })
        }
      : {}),
    sessionId: context.sessionId,
    executionId: context.executionId,
    ...(context.modelId === undefined ? {} : { modelId: context.modelId }),
    ...(context.recentImages === undefined
      ? {}
      : {
          recentImages: context.recentImages.map((image) => ({
            ...image,
            data: Buffer.from(image.data)
          }))
        }),
    ...(context.codeMode === undefined ? {} : { codeMode: context.codeMode })
  });
}
