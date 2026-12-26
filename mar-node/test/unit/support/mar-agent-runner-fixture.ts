import { type AgentEvent } from '../../../../mar-agent/src/index.js';
import { NodeConnector } from '../../../src/connector.js';

export function codeModeEvents(
  toolName: 'run_code' | 'run_code_wait',
  callId: string,
  status: 'completed' | 'failed',
  observations: readonly unknown[],
  options: {
    cached?: boolean;
    executionId?: string;
    input?: unknown;
    calls?: readonly unknown[];
    omitObservations?: boolean;
  } = {}
): [AgentEvent, AgentEvent] {
  const common = {
    timestamp: '2026-10-02T00:00:00.000Z',
    sessionId: 'observation-session',
    executionId: options.executionId ?? `execution-${callId}`,
    turnId: `turn-${callId}`
  };
  const started: AgentEvent = {
    ...common,
    eventId: `${callId}-started`,
    sequence: 1,
    type: 'tool.started',
    toolName,
    callId,
    input:
      options.input ??
      (toolName === 'run_code'
        ? { code: 'await tools.run_command({ command: "verify" });' }
        : { cellId: 'code-cell' })
  };
  const terminalBase = {
    ...common,
    eventId: `${callId}-terminal`,
    sequence: 2
  };
  let terminal: AgentEvent;
  if (status === 'completed') {
    const data = {
      cellId: 'code-cell',
      status: 'completed' as const,
      ...(options.cached === true ? { cached: true } : {})
    };
    if (options.calls !== undefined) Object.assign(data, { calls: options.calls });
    if (options.omitObservations !== true) Object.assign(data, { observations });
    terminal = {
      ...terminalBase,
      type: 'tool.completed',
      toolName,
      callId,
      summary: 'Code cell completed.',
      truncated: false,
      data
    };
  } else {
    terminal = {
      ...terminalBase,
      type: 'tool.failed',
      toolName,
      callId,
      code: 'MAR_AGENT_CODE_EXEC_FAILED',
      message: 'Code cell failed.'
    };
    const data = {
      cellId: 'code-cell',
      status: 'failed',
      ...(options.cached === true ? { cached: true } : {})
    };
    if (options.calls !== undefined) Object.assign(data, { calls: options.calls });
    if (options.omitObservations !== true) Object.assign(data, { observations });
    Object.assign(terminal, { data });
  }
  return [started, terminal];
}

export function operation(
  connector: NodeConnector,
  operationName: string,
  data: unknown
): Promise<unknown> {
  return (
    connector as unknown as {
      executeNodeOperation(operation: string, data: unknown): Promise<unknown>;
    }
  ).executeNodeOperation(operationName, data);
}
