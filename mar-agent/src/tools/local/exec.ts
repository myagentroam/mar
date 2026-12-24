import type { ClientToolDefinition, ExecResult, ToolExecutionResult } from '../contracts.js';
import { AgentError } from '../../error.js';
import { TOOL_EXECUTION_LIMITS } from '../execution-limits.js';
export type { ExecResult } from '../contracts.js';

/** Share the model-facing body across direct calls and original Code Mode observations. */
export function formatExecResult(result: ExecResult): ToolExecutionResult {
  const { displayOutput, executionSource, ...modelResult } = result;
  const visible: Partial<ExecResult> = { ...modelResult };
  if (result.stderr === '') delete visible.stderr;
  if (!result.truncated) {
    delete visible.truncated;
    // Incremental output may be smaller than the cumulative stream counts.
    if (result.stdoutBytes === Buffer.byteLength(result.stdout)) delete visible.stdoutBytes;
    if (result.stderrBytes === Buffer.byteLength(result.stderr)) delete visible.stderrBytes;
  }
  if (result.stdoutDroppedBytes === 0) delete visible.stdoutDroppedBytes;
  if (result.stderrDroppedBytes === 0) delete visible.stderrDroppedBytes;
  if (result.cached === false) delete visible.cached;
  return {
    content: JSON.stringify(visible),
    data: executionSource === undefined && displayOutput === undefined ? result : modelResult,
    ...(displayOutput === undefined && executionSource === undefined
      ? {}
      : { eventData: { ...modelResult, displayOutput, executionSource } }),
    truncated: result.truncated
  };
}

export type ExecInput =
  | {
      action?: 'start';
      command: string;
      cwd?: string;
      login?: boolean;
      timeoutMs?: number;
      yieldMs?: number;
    }
  | { action: 'poll'; processId: string; yieldMs?: number }
  | { action: 'write'; processId: string; data: string }
  | { action: 'cancel'; processId: string };
type ParsedExecInput =
  Exclude<ExecInput, { action: 'poll' }> | { action: 'poll'; processId: string; yieldMs: number };
export const execToolDefinition: ClientToolDefinition = {
  name: 'run_command',
  allowedCallers: ['direct', 'programmatic'],
  parallelSafety: 'safe',
  description:
    'Start a platform-native command, script, or program (cwd defaults to the workspace). Returns a stable data.processId (p_ plus 12 lowercase hex characters), status, bounded data.stdout and data.stderr, per-stream cumulative and dropped byte counts, and data.truncated. Check data.exitCode and data.stderr; completed does not imply success. Use run_command_wait with processId to wait, write stdin, or cancel. waitOutcome distinguishes completion from a wait timeout. Truncation or cancelling the initial wait does not stop the process. A direct wait interrupted by steer returns waitOutcome=interrupted and reason=steer. In Code Mode, steer interrupts only the outer cell wait; the nested process wait continues.',
  outputSchema: {
    type: 'object',
    required: ['content', 'data'],
    properties: {
      content: { type: 'string' },
      data: {
        type: 'object',
        required: [
          'status',
          'stdout',
          'stderr',
          'truncated',
          'stdoutBytes',
          'stderrBytes',
          'stdoutDroppedBytes',
          'stderrDroppedBytes'
        ],
        properties: {
          status: { enum: ['running', 'completed', 'cancelled'] },
          waitOutcome: { enum: ['snapshot', 'completion', 'timeout', 'yield', 'interrupted'] },
          reason: { enum: ['steer', 'superseded'] },
          processId: { type: 'string' },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
          exitCode: { type: ['number', 'null'] },
          truncated: { type: 'boolean' },
          stdoutBytes: { type: 'number' },
          stderrBytes: { type: 'number' },
          stdoutDroppedBytes: { type: 'number' },
          stderrDroppedBytes: { type: 'number' },
          cached: { type: 'boolean' }
        }
      }
    }
  },
  inputSchema: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'Platform-native command to start.'
      },
      cwd: {
        type: 'string',
        description:
          'Optional relative/absolute start directory; defaults to workspace. Command-internal relative paths resolve from this directory.'
      },
      login: {
        type: 'boolean',
        default: true,
        description:
          'Use the Shell login/profile initialization. Defaults to true; false skips login startup. Does not force an interactive Shell.'
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1,
        maximum: TOOL_EXECUTION_LIMITS.execMaxTimeoutMs,
        description:
          'Optional process lifetime limit in milliseconds. Omitted means no process timeout; yieldMs only controls waiting.'
      },
      yieldMs: {
        type: 'integer',
        minimum: 0,
        maximum: TOOL_EXECUTION_LIMITS.maxYieldMs,
        default: TOOL_EXECUTION_LIMITS.defaultYieldMs,
        description: `Initial wait window in milliseconds (default: ${TOOL_EXECUTION_LIMITS.defaultYieldMs}; floor: ${TOOL_EXECUTION_LIMITS.minYieldMs}).`
      }
    },
    required: ['command'],
    additionalProperties: false
  }
};

export const execWaitToolDefinition: ClientToolDefinition = {
  name: 'run_command_wait',
  allowedCallers: ['direct', 'programmatic'],
  parallelSafety: 'safe',
  description:
    'Wait for or control a Session-owned run_command process by processId. Default poll collects output until termination or the wait window ends; new output does not end the wait. run_command and run_command_wait share the buffer for incremental data.stdout and data.stderr. Only a new poll that starts waiting on the same process takes over the older poll, which returns normally with waitOutcome=interrupted and reason=superseded without consuming pending output or stopping the process. write sends data to stdin; cancel terminates the process or removes its cached result. For up to five minutes after terminal collection, later polls can replay a bounded terminal snapshot (data.cached=true), not new output. Cancelling the wait or interruption with reason=steer does not stop the process. Cannot start a process or extend its timeout. Check data.exitCode and data.stderr; completed does not imply success.',
  outputSchema: execToolDefinition.outputSchema!,
  inputSchema: {
    type: 'object',
    properties: {
      processId: {
        type: 'string',
        minLength: 1,
        description:
          'Copy the complete processId returned by run_command (p_ followed by 12 lowercase hex characters). Never use a cellId (c_); use run_code_wait for cells.'
      },
      action: { enum: ['poll', 'write', 'cancel'], default: 'poll' },
      yieldMs: {
        type: 'integer',
        minimum: 0,
        maximum: TOOL_EXECUTION_LIMITS.maxYieldMs,
        default: TOOL_EXECUTION_LIMITS.defaultYieldMs,
        description: `Poll wait window in milliseconds. Values below ${TOOL_EXECUTION_LIMITS.minYieldMs} are treated as ${TOOL_EXECUTION_LIMITS.minYieldMs}.`
      },
      data: { type: 'string', description: 'Required stdin data for write.' }
    },
    required: ['processId'],
    additionalProperties: false
  }
};

// Model-generated commands have reached spawn with literal NUL + "24" in place of
// a dollar sign and NUL + "60" in place of a backtick. Process arguments reject NUL
// before the shell (or an embedded script's own placeholder replacement) can run.
// Only the final command is eligible: valid JS also uses NUL as a temporary marker.
// This is a compatibility convention, not proof of the original Unicode spelling.
// Include related quotes, backslash and braces, but never consume a longer hex prefix.
const unicodeSuffix = /^(?:22|24|27|5c|60|7b|7d)(?![0-9a-f])/i;

export function normalizeCommandUnicode(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !('command' in input))
    return input;
  const { command } = input;
  if (typeof command !== 'string' || !command.includes('\0')) return input;
  const parts = command.split('\0');
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]!;
    // Never partially repair a command. The normal validator rejects any remaining NUL.
    if (!unicodeSuffix.test(part)) return input;
    parts[i] = String.fromCodePoint(Number.parseInt(part.slice(0, 2), 16)) + part.slice(2);
  }
  return { ...input, command: parts.join('') };
}

/** Validate the public entry points before delegating to the single process manager. */
export function execToolInput(
  name: 'run_command' | 'run_command_wait',
  value: unknown
): ParsedExecInput {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return invalidExecInput('Expected an object containing tool arguments.');
  const input = value as Record<string, unknown>;
  const allowed =
    name === 'run_command'
      ? ['command', 'cwd', 'login', 'timeoutMs', 'yieldMs']
      : ['processId', 'action', 'yieldMs', 'data'];
  if (Object.keys(input).some((key) => !allowed.includes(key)))
    return invalidExecInput(`Unexpected fields; expected only: ${allowed.join(', ')}.`);
  if (name === 'run_command') return parseExecInput(input);
  const action = input.action ?? 'poll';
  if (typeof action !== 'string' || !['poll', 'write', 'cancel'].includes(action))
    return invalidExecInput("Field 'action' must be one of: poll, write, cancel.");
  return parseExecInput({ ...input, action });
}

export function parseExecInput(value: unknown): ParsedExecInput {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return invalidExecInput('Expected an object containing tool arguments.');
  const input = value as Record<string, unknown>;
  const action = input.action ?? 'start';
  if (typeof action !== 'string' || !['start', 'poll', 'write', 'cancel'].includes(action))
    return invalidExecInput("Field 'action' must be one of: start, poll, write, cancel.");
  const requestedYieldMs = optionalBoundedInteger(
    'yieldMs',
    input.yieldMs,
    0,
    TOOL_EXECUTION_LIMITS.maxYieldMs
  );
  const yieldMs =
    requestedYieldMs === undefined
      ? undefined
      : Math.max(requestedYieldMs, TOOL_EXECUTION_LIMITS.minYieldMs);
  if (action === 'start') {
    if (typeof input.command !== 'string' || input.command.trim() === '')
      return invalidExecInput("Field 'command' must be a nonblank string.");
    if (input.command.includes('\0'))
      invalidExecInput("Field 'command' must not contain NUL characters.");
    if (input.cwd !== undefined && input.cwd !== null && typeof input.cwd !== 'string')
      return invalidExecInput("Field 'cwd' must be a string.");
    if (input.login !== undefined && input.login !== null && typeof input.login !== 'boolean')
      return invalidExecInput("Field 'login' must be a boolean.");
    const timeoutMs = optionalBoundedInteger(
      'timeoutMs',
      input.timeoutMs,
      1,
      TOOL_EXECUTION_LIMITS.execMaxTimeoutMs
    );
    return {
      ...(input.action === 'start' ? { action: 'start' as const } : {}),
      command: input.command,
      ...(typeof input.cwd === 'string' ? { cwd: input.cwd } : {}),
      ...(typeof input.login === 'boolean' ? { login: input.login } : {}),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(yieldMs === undefined ? {} : { yieldMs })
    };
  }
  if (typeof input.processId !== 'string' || input.processId === '')
    return invalidExecInput("Field 'processId' must be a nonempty string.");
  if (action === 'poll')
    return {
      action,
      processId: input.processId,
      yieldMs: yieldMs ?? TOOL_EXECUTION_LIMITS.defaultYieldMs
    };
  if (action === 'write') {
    if (typeof input.data !== 'string')
      return invalidExecInput("Field 'data' must be a string for action 'write'.");
    return { action, processId: input.processId, data: input.data };
  }
  return { action: 'cancel', processId: input.processId };
}

function optionalBoundedInteger(
  field: 'yieldMs' | 'timeoutMs',
  value: unknown,
  minimum: 0 | 1,
  maximum: number
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum) {
    let received: string;
    if (typeof value !== 'number') received = Array.isArray(value) ? 'array' : typeof value;
    else if (!Number.isInteger(value)) received = 'non-integer number';
    else received = value < 0 ? 'negative integer' : 'zero';
    invalidExecInput(`Field '${field}' must be an integer >= ${minimum}; received ${received}.`);
  }
  return Math.min(value, maximum);
}

function invalidExecInput(message: string): never {
  throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', message);
}
