import { quickjsWorkerAssets } from '../../process/runtime-assets.js';
import type { ClientToolDefinition } from '../contracts.js';
import { THOUGHT_TOOL_NAME } from '../../runtime/context/thought-contract.js';
import { randomUUID } from 'node:crypto';
import {
  isToolPermissionFailure,
  permissionStopFromError,
  ToolPermissionStopError
} from '../permissions.js';
import { SessionWorker } from './session-worker.js';
import { AgentError, describeAgentError } from '../../error.js';
import { WorkerPool } from './worker-pool.js';
import type { LocalProcessExecutor, LocalProcessSpawnRequest } from '../../process/contracts.js';

import { allowsDirectTool, allowsToolCaller } from '../callers.js';
import { inputSignature } from './input-signature.js';
export { projectCodeModeSearchResult } from '../../session/code-mode-search-projection.js';
import {
  orderToolDefinitions,
  stableToolDefinition,
  stableToolSchema
} from '../definition-projection.js';
import { CodeCells, type CellOutput } from './cells.js';
import { explainCompilerFailure } from './heredoc.js';
import { parseCodeInput, type CodeProgram } from './source.js';
import { newObservationId } from './observations.js';
import { renderObservations } from '../../session/code-observation-projection.js';
import type {
  CodeObservation,
  CodeToolCallRecord
} from '../../session/code-observation-contract.js';
import { parseCodeModeStateMutations, parseCodeModeTouches } from '../../session/code-state.js';
import { BoundedTextOutput, renderCapturedText } from './text-output.js';
import type { ToolCall, ToolExecutionContext, ToolExecutionResult } from '../contracts.js';
import { TOOL_EXECUTION_LIMITS as limits } from '../execution-limits.js';
import { createToolCallScheduler } from '../scheduler.js';
import { WorkspacePathResolver } from '../shared/path-resolver.js';
import { guestResult, CellAttachments } from './attachments.js';
import { visibleProcessStream } from '../../session/tool-result-projection.js';
import { structuredToolFailureData, boundedModelToolOutput } from '../output-projection.js';
import { failedToolResultExtensions } from '../result-extensions.js';

const cellWaitDescription = `Zero returns an immediate snapshot. Positive waits have a ${limits.minYieldMs} ms floor plus ${limits.codeYieldGraceMs} ms grace, capped at ${limits.maxYieldMs} ms total.`;

// Keep REPL semantics on the tool, not in the system prompt. Only demonstrate
// an operation in the current directory; callers choose what to display.
function codeModeDescription(hasRead: boolean): string {
  const example = hasRead
    ? `
  Example: async function lines(path, offset, limit = 40) { const r = await tools.read({ reads: [{ path, offset, limit }] }); return r.data.results[0] }
  const path = "src/main.ts"; const file = await lines(path, 1); observe.text([file.path, file.content]);
  Later cell: const part = await lines(path, 120); observe.text([part.path, part.content]);`
    : '';
  return `Run JavaScript with programmatic tools in a persistent Session REPL. Describe the goal in \`activity\` before writing \`code\`.

- Reuse top-level variables and functions by name in later cells. You can redeclare them. Assignments and object edits carry over too. Wait for a cell to finish before relying on its declarations.
- For work you expect to repeat, define a function once and call it in later cells.${example}
- Small JSON values and standalone functions carry over. A function can use shared names and current tools, but cannot keep private variables from an enclosing function. Large or least recently used bindings may be lost.
- Keep related calls in one cell when the script can decide what comes next.

Tool calls:
- tools.NAME(input) returns an awaitable. Only parameterless tools accept omitted input. Input signatures are API docs, not code: ? marks optional fields; objects in signatures allow only listed keys unless additional keys are indicated. Write JavaScript.
- Process results in JavaScript and observe only what you need.
- Optional: for await (const e of tools.NAME.stream(input)) { ... } yields {type:'data', data} events, then {type:'result', result}. run_command streams an initial {channel, text} prefix. Use the final result for the full visible range; do not count the prefix twice. Breaking doesn't cancel the call.
- Read structured fields from result.data. Results use the MAR envelope: { content?: string, data?: unknown, images?: Array<{mimeType:string,byteSize?:number}>, truncated?: boolean }. Redundant JSON content is omitted when it exactly renders data; independent rendered text remains in content.
- A cell cannot finish successfully with unconsumed tool calls or pending operations.
- Tool execution errors reject with code/message and optional public data. On failure, emitted output and initialized bindings can remain; completed tool effects are not rolled back.
- Call a known tool by name without searching first. Use tools.tool_search if available to look up a missing schema.

Output (two methods only):
- observe.text(value) emits strings or JSON values directly. Use it for saved data from earlier cells, which is a snapshot. Label source excerpts with paths and line numbers.
- observe.result(result) shows the original tool output or caught tool error from this cell. Passing an original result to either method includes its media. Pass a field or derived value for partial output. JavaScript receives media metadata only.
- Observations are returned in registration order; registering one does not trigger a new model request. JavaScript return values are not emitted as observations.

Use Code Mode heredocs for multiline commands, embedded scripts, patches and escape-heavy text. Write backticks, backslashes, quotes and \${...} directly in the body without JavaScript escaping or placeholders. Use template literals when JavaScript interpolation is needed.

Assign <<'TAG' to a variable, then pass the string to the tool. End with the same tag alone, unindented, on a line that does not occur in the body. The final newline is preserved.

const cmd = <<'HDOC_SH'
python3 - <<'PY'
print('Run \`npm install\` before \${action}.\\n')
PY
HDOC_SH

await tools.run_command({command: cmd});
// ...

const patch = <<'HDOC_PATCH'
*** Begin Patch
*** Add File: example.md
+Run \`npm test\` before \${action}.
*** End Patch
HDOC_PATCH
await tools.apply_patch(patch);

Execution environment:
- Code runs in a restricted ECMAScript context with standard built-ins (including eval and Function) and top-level await, not Node.js or a browser. Module imports, filesystem and network APIs are unavailable.
- Avoid control characters as placeholders. Never pass literal NUL to run_command.
- await cell.sleep(ms) performs a cancellable delay; ms is an integer from 0 to ${limits.codeSleepMaxMs}.
- cell.yield_control(): void lets the outer wait return with accumulated output while the cell continues running.
- Optionally start source with // @options: {"yieldMs": ${limits.defaultYieldMs}}. yieldMs sets only this wait (0..${limits.maxYieldMs} ms, default ${limits.defaultYieldMs}), not nested waits or timeouts. ${cellWaitDescription}
- status shows the cell state; waitOutcome shows why the wait ended. A wait timeout or steer (waitOutcome=interrupted, reason=steer) leaves the cell and nested waits running.
- Cells can keep running after your turn ends or is cancelled. Use run_code_wait with cellId to poll or cancel. Processes can outlive the cell; cancel them separately with run_command_wait.`;
}

export const codeModeToolDefinition: ClientToolDefinition = {
  name: 'run_code',
  description: codeModeDescription(false),
  inputMode: 'json',
  inputSchema: {
    type: 'object',
    properties: {
      activity: {
        type: 'string',
        minLength: 1,
        description: "A short action title in the user's language describing the goal of this call."
      },
      code: {
        type: 'string',
        description: 'JavaScript for this REPL cell.'
      }
    },
    required: ['activity', 'code'],
    additionalProperties: false
  },
  allowedCallers: ['direct'],
  parallelSafety: 'safe'
};

export const codeExecWaitToolDefinition: ClientToolDefinition = {
  name: 'run_code_wait',
  description:
    'Call directly to poll or cancel a cell. Poll returns only new output. Repeat reads may replay a bounded final result marked cached. Running cells cannot resume after a restart.',
  inputSchema: {
    type: 'object',
    properties: {
      cellId: {
        type: 'string',
        description: 'Copy the full cellId from run_code (c_ plus 12 lowercase hex characters).'
      },
      yieldMs: {
        type: 'integer',
        minimum: 0,
        maximum: limits.maxYieldMs,
        default: limits.defaultYieldMs,
        description: `Poll wait window in milliseconds, not a cell or nested tool timeout. ${cellWaitDescription}`
      },
      action: {
        type: 'string',
        enum: ['poll', 'cancel'],
        description: 'Default: poll. cancel stops the cell and waits for pending calls.'
      }
    },
    required: ['cellId'],
    additionalProperties: false
  },
  allowedCallers: ['direct'],
  parallelSafety: 'safe'
};

/** Deferred definitions travel in search results, not in the stable Code Mode description. */
export function projectCodeModeTools(
  tools: readonly ClientToolDefinition[],
  residentTools: readonly ClientToolDefinition[] = tools
): ClientToolDefinition[] {
  const codeModeEnabled = tools.some(
    (tool) => tool.name === 'run_code' && allowsToolCaller(tool, 'direct')
  );
  const direct = tools
    .filter((tool) => allowsDirectTool(tool, codeModeEnabled))
    .map(stableToolDefinition);
  if (!codeModeEnabled) return direct;
  const programmatic = orderToolDefinitions(
    residentTools.filter((tool) => allowsToolCaller(tool, 'programmatic'))
  );
  // The resident directory is already scoped by run_code; keep caller hints on standalone discovery.
  // Emit docs, not JSON strings containing JSON: fallback fragments must be escaped only once.
  // Keep declarations at the start of a line, even for multiline third-party descriptions.
  const reference = programmatic
    .map(({ name, inputSchema, description }) => {
      const call = /^[a-zA-Z_$][\w$]*$/.test(name)
        ? `tools.${name}`
        : `tools[${JSON.stringify(name)}]`;
      const signature = inputSignature(stableToolSchema(inputSchema)).replace(
        /\r\n?|\n|\u2028|\u2029/g,
        '\n    '
      );
      return `${call}(${signature})\n  ${description.replace(/\r\n?|\n|\u2028|\u2029/g, '\n  ')}`;
    })
    .join('\n');
  // A tool description may itself contain a fenced example. Do not rewrite its content.
  let width = 3;
  for (const [ticks] of reference.matchAll(/`{3,}/g)) width = Math.max(width, ticks.length + 1);
  const fence = '`'.repeat(width);
  const directory = `${fence}\n${reference}\n${fence}`;
  if (Buffer.byteLength(directory) > 48 * 1024)
    throw new AgentError(
      'MAR_AGENT_TOOL_EXPOSURE_LIMIT',
      'Programmatic tool directory is too large.'
    );
  return direct.map((tool) =>
    tool.name === 'run_code'
      ? {
          ...tool,
          description: `${codeModeDescription(programmatic.some((entry) => entry.name === 'read'))}\nProgrammatic tools:\n${directory}`
        }
      : tool
  );
}

const parameterlessSchemaKeys = new Set([
  'type',
  'properties',
  'additionalProperties',
  'required',
  'title',
  'description',
  '$schema',
  '$comment'
]);

function isParameterlessTool(tool: ClientToolDefinition): boolean {
  // Auto permission projection can preserve eligibility from the business schema.
  if (tool.parameterless === true) return true;
  const schema = tool.inputSchema;
  return (
    (tool.inputMode ?? 'json') === 'json' &&
    schema?.type === 'object' &&
    schema.additionalProperties === false &&
    schema.properties !== null &&
    typeof schema.properties === 'object' &&
    !Array.isArray(schema.properties) &&
    Object.keys(schema.properties).length === 0 &&
    (schema.required === undefined ||
      (Array.isArray(schema.required) && schema.required.length === 0)) &&
    Object.entries(schema).every(
      ([key, value]) => value === undefined || parameterlessSchemaKeys.has(key)
    )
  );
}

const environmentKeys = [
  'PATH',
  'Path',
  'SystemRoot',
  'WINDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'TZ'
];

/** Owns local Code Mode workers and their tool bridge; CodeCells owns retained cell output. */
export class CodeModeTool {
  readonly #cells = new CodeCells();
  readonly #pool = new WorkerPool();
  readonly #worker = quickjsWorkerAssets();
  readonly #sessions = new Map<
    string,
    {
      worker: Promise<SessionWorker>;
      startup: AbortController;
      waiting: number;
      ready: boolean;
    }
  >();
  start(value: unknown, context: ToolExecutionContext) {
    return this.#cells.start(value, context, (program, detached, output) =>
      this.#execute(program, detached, output)
    );
  }
  wait(value: unknown, context: ToolExecutionContext) {
    return this.#cells.wait(value, context);
  }
  listSessionResources(sessionId: string) {
    return this.#cells.snapshot(sessionId);
  }
  readonly #active = new Map<AbortController, { sessionId: string; done: Promise<void> }>();
  constructor(
    private readonly paths: WorkspacePathResolver,
    private readonly environment: NodeJS.ProcessEnv = {},
    private readonly executor: LocalProcessExecutor,
    private readonly signalProcessTree: (
      child: import('node:child_process').ChildProcessWithoutNullStreams,
      signal: NodeJS.Signals
    ) => Promise<void>
  ) {}

  async execute(
    value: unknown,
    context: ToolExecutionContext,
    output?: CellOutput
  ): Promise<ToolExecutionResult> {
    return this.#execute(parseCodeInput(value).program, context, output);
  }

  async #execute(
    program: CodeProgram,
    context: ToolExecutionContext,
    output?: CellOutput
  ): Promise<ToolExecutionResult> {
    if (!context.codeMode)
      throw new AgentError(
        'MAR_AGENT_TOOL_NOT_AVAILABLE',
        'Code Mode tool dispatch is unavailable.'
      );
    context.signal.throwIfAborted();
    if (this.#active.size >= limits.codeMaxConcurrentCells)
      throw new AgentError(
        'MAR_AGENT_PROCESS_LIMIT',
        `The Local Host shared running-cell limit (${limits.codeMaxConcurrentCells}) was reached.`
      );
    const controller = new AbortController();
    const signal = AbortSignal.any([context.signal, controller.signal]);
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#active.set(controller, { sessionId: context.sessionId, done });
    try {
      return await this.#run(program, { ...context, signal }, controller, output);
    } finally {
      this.#active.delete(controller);
      release();
    }
  }

  async dispose(sessionId?: string) {
    await this.#cells.dispose(sessionId);
    const active = [...this.#active].filter(
      ([, entry]) => sessionId === undefined || entry.sessionId === sessionId
    );
    for (const [controller] of active)
      controller.abort(
        new AgentError('MAR_AGENT_CODE_CANCELLED', 'Code Mode resources were released.')
      );
    await Promise.all(active.map(([, entry]) => entry.done));
    await this.#pool.dispose(sessionId);
  }

  async #run(
    program: CodeProgram,
    context: ToolExecutionContext,
    controller: AbortController,
    output?: CellOutput
  ): Promise<ToolExecutionResult> {
    const cwd = await this.paths.resolve('.');
    context.signal.throwIfAborted();
    const environment = Object.fromEntries(
      environmentKeys.flatMap((key) => {
        const value = this.environment[key];
        return value === undefined ? [] : [[key, value]];
      })
    );
    // Finish the tool snapshot before spawning; a schema read can fail before cleanup is installed.
    const available = new Set<string>();
    const parameterlessTools: string[] = [];
    for (const tool of context.codeMode!.tools) {
      if (tool.name === 'run_code') continue;
      available.add(tool.name);
      if (isParameterlessTool(tool)) parameterlessTools.push(tool.name);
    }
    type Job = ToolCall & { onData?: ToolExecutionContext['onStreamData'] };
    const invoke = createToolCallScheduler<Job, ToolExecutionResult>(
      context.codeMode!.tools,
      async ({ onData, ...call }) => {
        context.signal.throwIfAborted();
        return onData
          ? context.codeMode!.invoke(call, context.signal, onData)
          : context.codeMode!.invoke(call, context.signal);
      }
    );
    // Snapshot potentially throwing Host getters before taking ownership of a worker.
    const { state, stateRecency, listedTools, commitState } = context.codeMode!;
    const request: LocalProcessSpawnRequest = {
      command: process.execPath,
      args: [
        `--max-old-space-size=${limits.codeHeapMegabytes}`,
        this.#worker.entry,
        this.#worker.core,
        this.#worker.variant
      ],
      cwd,
      shell: false,
      environment,
      environmentKeys: Object.keys(environment),
      runtimeDirectories: this.#worker.runtimeDirectories,
      detached: process.platform !== 'win32',
      owner: { sessionId: context.sessionId }
    };
    const lease = randomUUID();
    // Session owns the runtime. Execution credentials and tool sets stay on
    // each listener, never in the shared state or worker environment.
    const open = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      const cached = this.#pool.take(request);
      if (!cached) this.#pool.trim(this.#active.size);
      const child = cached ?? (await this.executor.spawn({ ...request, signal }));
      return new SessionWorker(child, request, !!commitState, state, stateRecency);
    };
    context.signal.throwIfAborted();
    let lane = this.#sessions.get(context.sessionId);
    if (!lane) {
      const startup = new AbortController();
      // Publish the lane and subscribe before calling a possibly reentrant executor.
      lane = {
        worker: Promise.resolve().then(() => open(startup.signal)),
        startup,
        waiting: 0,
        ready: false
      };
      this.#sessions.set(context.sessionId, lane);
    }
    // Cancellation belongs to the launch, not to the cell that happened to
    // request it first. A later caller must not join an abandoned launch.
    const releaseStart = () => {
      if (--lane.waiting || lane.ready) return;
      if (this.#sessions.get(context.sessionId) === lane) this.#sessions.delete(context.sessionId);
      lane.startup.abort(context.signal.reason);
    };
    lane.waiting++;
    context.signal.addEventListener('abort', releaseStart, { once: true });
    let worker: SessionWorker;
    try {
      worker = await lane.worker;
      lane.ready = true;
    } catch (error) {
      if (this.#sessions.get(context.sessionId) === lane) this.#sessions.delete(context.sessionId);
      throw error;
    } finally {
      context.signal.removeEventListener('abort', releaseStart);
      if (!context.signal.aborted) lane.waiting--;
    }
    worker.users++;
    const { child } = worker;
    const text = new BoundedTextOutput(limits.codeMaxOutputBytes);
    const images: NonNullable<ToolExecutionResult['images']>[number][] = [];
    const observations: CodeObservation[] = [];
    const attachments = new CellAttachments();
    let observationBytes = 0;
    const appendObservation = (
      value: CodeObservation,
      originalBytes?: number,
      display?: CodeObservation
    ) => {
      const capture = new BoundedTextOutput(
        Math.max(0, limits.codeMaxOutputBytes - observationBytes),
        ''
      );
      const body = value.type === 'tool_result' ? value.result.content : value.value;
      capture.append(body);
      const bounded = capture.snapshot();
      observationBytes += bounded.retainedBytes;
      text.append(body, originalBytes ?? Buffer.byteLength(body));
      output?.text(body, originalBytes ?? Buffer.byteLength(body));
      const observation: CodeObservation =
        value.type === 'tool_result'
          ? {
              ...value,
              result: {
                ...value.result,
                content: bounded.text,
                truncated: value.result.truncated === true || bounded.droppedBytes > 0
              }
            }
          : {
              ...value,
              value: bounded.text,
              truncated: value.truncated === true || bounded.droppedBytes > 0
            };
      observations.push(observation);
      output?.observe(
        observation,
        display ?? value,
        display !== undefined &&
          (display.type === 'tool_result'
            ? display.result.truncated === true
            : display.truncated === true)
      );
    };
    const toolResults = new Map<
      string,
      {
        source: { callId: string; toolName: string; input: unknown };
        outcome: 'completed' | 'failed';
        result: ToolExecutionResult;
      }
    >();
    let transportBytes = 0;
    let calls = 0;
    let complete = false;
    let checkpoint: Promise<void> | undefined;
    const { promise: terminal, resolve: finished } = Promise.withResolvers<void>();
    let failure: unknown;
    const seen = new Set<number>();
    const pending = new Set<Promise<void>>();
    let started = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      failure ??= context.signal.reason;
      if (complete || !started) {
        finished();
        return;
      }
      child.stdin.write(JSON.stringify({ kind: 'cancel', lease }) + '\n');
      deadline = setTimeout(() => {
        if (worker.users > 1) return;
        worker.reusable = false;
        void this.signalProcessTree(child, 'SIGKILL').catch(() => finished());
      }, 5000);
      deadline.unref();
    };
    const fail = (error: unknown) => {
      failure ??= error;
      // The cell owns the first failure. Pending siblings inherit only cancellation,
      // never another call's error (e.g. PROCESS_NOT_FOUND for a valid poll).
      if (!controller.signal.aborted)
        controller.abort(
          new AgentError(
            'MAR_AGENT_CODE_CANCELLED',
            'Nested call cancelled because its Code Mode cell failed.'
          )
        );
    };
    context.signal.addEventListener('abort', abort, { once: true });
    // A producer must never wait for guest consumption while holding a scheduler barrier.
    // Bound both queued bytes and small frames across all streams; never drop data silently.
    const streams = new Set<number>();
    let streamBytes = 0;
    let streamFrames = 0;
    const write = (message: object, stream = false) => {
      context.signal.throwIfAborted();
      const frame = JSON.stringify({ ...message, lease }) + '\n';
      const bytes = Buffer.byteLength(frame);
      if (stream) {
        streamBytes += bytes;
        if (++streamFrames > limits.codeMaxStreamFrames || streamBytes > limits.codeMaxStreamBytes)
          throw new AgentError(
            'MAR_AGENT_TOOL_OUTPUT_LIMIT',
            'Code Mode exceeded its tool stream limit.'
          );
      }
      transportBytes += bytes;
      if (bytes > limits.codeMaxFrameBytes || transportBytes > limits.codeMaxTransportBytes)
        throw new AgentError(
          'MAR_AGENT_TOOL_OUTPUT_LIMIT',
          'Code Mode exceeded its message transfer limit.'
        );
      return new Promise<void>((resolve, reject) => {
        child.stdin.write(frame, (error) => (error ? reject(error) : resolve()));
      });
    };
    const publish = (id: number, data: unknown) => {
      if (!streams.has(id) || context.signal.aborted) return;
      if (data === undefined)
        return fail(new AgentError('MAR_AGENT_CODE_PROTOCOL_ERROR', 'Invalid tool stream data.'));
      try {
        void write({ kind: 'data', id, data }, true).catch(fail);
      } catch (error) {
        // Stop the producer's tap synchronously, even during a burst in the same tick.
        fail(error);
      }
    };
    const receive = (frame: Record<string, unknown>) => {
      if (complete)
        throw new AgentError(
          'MAR_AGENT_CODE_PROTOCOL_ERROR',
          'Code Mode sent data after completion.'
        );
      if (frame.kind === 'observe' && frame.observation && typeof frame.observation === 'object') {
        const value = frame.observation as Record<string, unknown>;
        if (observations.length >= 4096)
          throw new AgentError('MAR_AGENT_TOOL_OUTPUT_LIMIT', 'Too many Code Mode observations.');
        let observation: CodeObservation;
        let displayObservation: CodeObservation | undefined;
        if (value.type === 'tool_result' && typeof value.operationId === 'string') {
          const original = toolResults.get(value.operationId);
          if (!original)
            throw new AgentError('MAR_AGENT_CODE_PROTOCOL_ERROR', 'Unknown observation source.');
          const bounded = {
            content: original.result.content,
            truncated: original.result.truncated === true
          };
          const id = newObservationId();
          const { media, pictures } = attachments.observe(
            original.result,
            id,
            context.codeMode?.supportsImages === true
          );
          const indices = pictures.map((image) => {
            output?.image(image);
            return images.push(image) - 1;
          });
          for (const part of media) output?.media(part);
          const data = [
            'run_command',
            'run_command_wait',
            'apply_patch',
            'agent_start',
            'agent_wait',
            'agent_message',
            'agent_cancel'
          ].includes(original.source.toolName)
            ? original.result.data
            : undefined;
          observation = {
            type: 'tool_result',
            id,
            source: original.source,
            outcome: original.outcome,
            result: {
              content: bounded.content,
              truncated: original.result.truncated === true || bounded.truncated,
              ...(data === undefined ? {} : { data }),
              ...(indices?.length ? { imageIndices: indices } : {})
            }
          };
          const display = original.result.eventData?.displayOutput;
          if (
            (original.source.toolName === 'run_command' ||
              original.source.toolName === 'run_command_wait') &&
            display !== null &&
            typeof display === 'object' &&
            'stdout' in display &&
            'stderr' in display &&
            typeof display.stdout === 'string' &&
            typeof display.stderr === 'string'
          )
            displayObservation = {
              ...observation,
              result: {
                content: '',
                data: { stdout: display.stdout, stderr: display.stderr },
                truncated:
                  ('stdoutDroppedBytes' in display && Number(display.stdoutDroppedBytes) > 0) ||
                  ('stderrDroppedBytes' in display && Number(display.stderrDroppedBytes) > 0)
              }
            };
        } else if (
          value.type === 'value' &&
          typeof value.value === 'string' &&
          ['text', 'json'].includes(String(value.format))
        ) {
          observation = {
            type: 'value',
            id: newObservationId(),
            format: value.format as 'text' | 'json',
            value: value.value,
            truncated:
              typeof value.originalBytes === 'number' &&
              value.originalBytes > Buffer.byteLength(value.value)
          };
          if (typeof value.displayValue === 'string') {
            if (Buffer.byteLength(value.displayValue) > 10_000)
              throw new AgentError(
                'MAR_AGENT_CODE_PROTOCOL_ERROR',
                'Code Mode sent oversized display text.'
              );
            displayObservation = {
              ...observation,
              value: value.displayValue,
              truncated:
                typeof value.originalBytes === 'number' &&
                value.originalBytes > Buffer.byteLength(value.displayValue)
            };
          }
        } else throw new AgentError('MAR_AGENT_CODE_PROTOCOL_ERROR', 'Invalid observation frame.');
        appendObservation(
          observation,
          value.type === 'value' && typeof value.originalBytes === 'number'
            ? value.originalBytes
            : undefined,
          displayObservation
        );
      } else if (frame.kind === 'stream.close' && Number.isSafeInteger(frame.id)) {
        streams.delete(frame.id as number);
      } else if (frame.kind === 'yield') {
        output?.yield();
      } else if (
        frame.kind === 'call' &&
        Number.isSafeInteger(frame.id) &&
        typeof frame.name === 'string'
      ) {
        const id = frame.id as number;
        if (seen.has(id) || ++calls > limits.codeMaxCalls)
          throw new AgentError(
            'MAR_AGENT_CODE_PROTOCOL_ERROR',
            'Code Mode call ID or call count is invalid.'
          );
        seen.add(id);
        const source = {
          callId: randomUUID(),
          toolName: frame.name as string,
          input: frame.arguments
        };
        const operationId = typeof frame.operationId === 'string' ? frame.operationId : String(id);
        const recordCall = (value: CodeToolCallRecord) => output?.call(value);
        recordCall({ ...source, status: 'running' });
        const job = (async () => {
          let rawOutput: ToolExecutionResult;
          try {
            if (frame.name === 'run_code' || !available.has(frame.name as string))
              throw new AgentError(
                'MAR_AGENT_TOOL_NOT_AVAILABLE',
                'The requested nested tool is unavailable.'
              );
            if (frame.stream === true) streams.add(id);
            const publishData = (data: unknown) => publish(id, data);
            rawOutput = await invoke({
              name: frame.name as string,
              arguments: frame.arguments,
              callId: source.callId,
              ...(frame.stream === true
                ? {
                    onData:
                      source.toolName === 'run_command'
                        ? visibleProcessStream(publishData)
                        : publishData
                  }
                : {})
            }).finally(() => streams.delete(id));
          } catch (error) {
            const diagnostic = describeAgentError(error, 'MAR_AGENT_HOST_OPERATION_FAILED');
            recordCall({
              ...source,
              status: 'failed',
              ...(failedToolResultExtensions(error)
                ? { resultExtensions: failedToolResultExtensions(error)! }
                : {}),
              error: { code: diagnostic.code, message: diagnostic.message }
            });
            // Finish the call ledger even when the guest can no longer receive replies.
            if (context.signal.aborted) return;
            const data = structuredToolFailureData(source.toolName, error);
            const failureResult: ToolExecutionResult = {
              content: JSON.stringify({
                error: diagnostic.code,
                message: diagnostic.message,
                ...(data === undefined ? {} : { data })
              }),
              ...(data === undefined ? {} : { data })
            };
            const permissionStop = permissionStopFromError(error);
            if (isToolPermissionFailure(error))
              failureResult.data = { error: diagnostic.code, message: diagnostic.message };
            toolResults.set(operationId, { source, outcome: 'failed', result: failureResult });
            if (isToolPermissionFailure(error)) {
              await write({ id, ok: true, output: { data: failureResult.data } });
              return;
            }
            if (permissionStop) {
              fail(error);
              return;
            }
            await write({
              id,
              ok: false,
              error: {
                code: diagnostic.code,
                message: diagnostic.message,
                ...(data === undefined ? {} : { data })
              }
            });
            return;
          }
          // Delivery limits fail the cell, not the tool whose side effects already completed.
          const { resultExtensions, calls: retainedCalls, ...output } = rawOutput;
          if (source.toolName === 'run_code_wait')
            for (const nested of retainedCalls ?? []) {
              if (nested.toolName === THOUGHT_TOOL_NAME && nested.status === 'completed')
                recordCall(nested);
            }
          recordCall({
            ...source,
            status: 'completed',
            ...(resultExtensions ? { resultExtensions } : {}),
            result: {
              content: '',
              truncated: output.truncated === true,
              data: [
                'apply_patch',
                'agent_start',
                'agent_wait',
                'agent_message',
                'agent_cancel'
              ].includes(source.toolName)
                ? output.data
                : undefined
            }
          });
          attachments.retain(output);
          const visible = boundedModelToolOutput(source.toolName, output.content, output.data);
          const truncated = output.truncated === true || visible.truncated;
          toolResults.set(operationId, {
            source,
            outcome: 'completed',
            result: { ...output, content: visible.evidenceContent ?? visible.content, truncated }
          });
          await write({
            id,
            ok: true,
            output: guestResult({
              content: visible.content,
              data: visible.data,
              ...(output.images ? { images: output.images } : {}),
              ...(visible.truncated ||
              (visible.evidenceContent === undefined && output.truncated === true)
                ? { truncated: true }
                : {})
            })
          });
        })().catch(fail);
        pending.add(job);
        void job.finally(() => pending.delete(job));
      } else
        throw new AgentError('MAR_AGENT_CODE_PROTOCOL_ERROR', 'Code Mode sent an invalid message.');
    };
    worker.attach(lease, {
      fail(error) {
        complete = true;
        fail(error);
        finished();
      },
      receive(frame, bytes) {
        transportBytes += bytes;
        const terminalFrame = frame.kind === 'done' || frame.kind === 'error';
        if (transportBytes > limits.codeMaxTransportBytes) {
          fail(
            new AgentError(
              'MAR_AGENT_TOOL_OUTPUT_LIMIT',
              'Code Mode exceeded its message transfer limit.'
            )
          );
        }
        if (!terminalFrame) {
          if (!context.signal.aborted) {
            try {
              receive(frame);
            } catch (error) {
              fail(error);
            }
          }
          return;
        }
        complete = true;
        if (frame.reusable !== true) worker.reusable = false;
        if (frame.stateMutations !== undefined) {
          checkpoint = worker.commit(
            context.codeMode!,
            parseCodeModeStateMutations(frame.stateMutations),
            parseCodeModeTouches(frame.stateTouches)
          );
        }
        if (frame.kind === 'error') {
          const code =
            typeof frame.code === 'string' ? frame.code.slice(0, 128) : 'MAR_AGENT_CODE_FAILED';
          const message = String(frame.message).slice(0, 4096);
          const diagnostic =
            code === 'MAR_AGENT_CODE_SYNTAX_ERROR' && !program.hasHeredocs
              ? explainCompilerFailure(program.code, message)
              : message;
          fail(new AgentError(code, diagnostic.slice(0, 4096)));
        } else if (pending.size)
          fail(
            new AgentError(
              'MAR_AGENT_CODE_INCOMPLETE',
              'Code Mode returned with unawaited tool calls; completed operations are not rolled back.'
            )
          );
        finished();
      }
    });
    try {
      if (context.signal.aborted) abort();
      else {
        started = true;
        const sent = write({
          ...program,
          tools: [...available],
          listedTools,
          parameterlessTools,
          ...(worker.initialState ?? { state: [], reload: false }),
          limits: {
            memoryBytes: limits.codeMemoryBytes,
            idleRssBytes: limits.codeHeapMegabytes * 1024 * 1024,
            stackBytes: limits.codeStackBytes,
            timeoutMs: limits.codeTimeoutMs,
            outputBytes: limits.codeMaxOutputBytes,
            stateEntries: limits.codeStateMaxEntries,
            stateMutations: limits.codeStateMaxMutations,
            stateKeyBytes: limits.codeStateMaxKeyBytes,
            stateValueBytes: limits.codeStateMaxValueBytes,
            stateTotalBytes: limits.codeStateMaxTotalBytes,
            sleepMs: limits.codeSleepMaxMs
          }
        });
        delete worker.initialState;
        await sent;
      }
      await terminal;
      await checkpoint;
      const permissionStop = context.codeMode?.permissionStop?.();
      if (permissionStop) throw new ToolPermissionStopError(permissionStop);
      if (failure !== undefined) throw failure;
      const captured = text.snapshot();
      const result = {
        content: observations.length
          ? renderObservations(observations)
          : renderCapturedText(captured, images.length) || '[]',
        observations,
        data: {
          toolCalls: calls,
          outputBytes: captured.originalBytes,
          outputDroppedBytes: captured.droppedBytes
        },
        truncated: captured.droppedBytes > 0,
        ...(attachments.media.length ? { media: attachments.media } : {}),
        ...(images.length ? { images } : {})
      };
      return result;
    } finally {
      clearTimeout(deadline);
      context.signal.removeEventListener('abort', abort);
      controller.abort(new AgentError('MAR_AGENT_CODE_CANCELLED', 'Code Mode cell has ended.'));
      worker.listeners.delete(lease);
      if (--worker.users === 0) {
        if (this.#sessions.get(context.sessionId) === lane)
          this.#sessions.delete(context.sessionId);
        if (!worker.detach() || !complete || !this.#pool.release(worker.request, child)) {
          const closed = worker.waitForExit();
          await this.signalProcessTree(child, 'SIGKILL');
          await closed;
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
        }
      }
      await Promise.allSettled(pending);
    }
  }
}
