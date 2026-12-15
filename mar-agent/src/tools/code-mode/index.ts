import type { ClientToolDefinition } from '../contracts.js';
import { THOUGHT_TOOL_NAME } from '../../runtime/context/thought-contract.js';
import { randomUUID } from 'node:crypto';
import {
  isToolPermissionFailure,
  permissionStopFromError,
  ToolPermissionStopError
} from '../permissions.js';
import { createRequire } from 'node:module';
import { dirname, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AgentError, describeAgentError } from '../../error.js';
import { WorkerPool } from './worker-pool.js';
import type { LocalProcessExecutor, LocalProcessSpawnRequest } from '../../process/contracts.js';

import { allowsDirectTool, allowsToolCaller } from '../callers.js';
import { projectProgrammaticTool } from '../../session/code-mode-search-projection.js';
export { projectCodeModeSearchResult } from '../../session/code-mode-search-projection.js';
import { orderToolDefinitions, stableToolDefinition } from '../definition-projection.js';
import { CodeCells, type CellOutput } from './cells.js';
import { parseCodeInput, type CodeProgram } from './source.js';
import { newObservationId } from './observations.js';
import { renderObservations } from '../../session/code-observation-projection.js';
import type {
  CodeObservation,
  CodeToolCallRecord
} from '../../session/code-observation-contract.js';
import {
  parseCodeModeStateMutations,
  parseCodeModeTouches,
  type CodeModeStateMutation
} from '../../session/code-state.js';
import { BoundedTextOutput, renderCapturedText } from './text-output.js';
import type { ToolCall, ToolExecutionContext, ToolExecutionResult } from '../contracts.js';
import { TOOL_EXECUTION_LIMITS as limits } from '../execution-limits.js';
import { createToolCallScheduler } from '../scheduler.js';
import { WorkspacePathResolver } from '../shared/path-resolver.js';
import { detectImageMime } from '../local/view-image.js';
import { isModelImageUrl } from '../../model/image.js';
import { structuredToolFailureData } from '../output-projection.js';
import { failedToolResultExtensions } from '../result-extensions.js';

const cellWaitDescription = `Zero returns an immediate snapshot. Positive waits have a ${limits.minYieldMs} ms floor plus ${limits.codeYieldGraceMs} ms grace, capped at ${limits.maxYieldMs} ms total.`;

export const codeModeToolDefinition: ClientToolDefinition = {
  name: 'code_exec',
  // Source can contain private notes. Publish safe source with the settled cell instead.
  eventInputFields: [],
  description: `Run JavaScript with programmatic tools.
- Each cell uses a fresh restricted ECMAScript runtime with standard built-ins (including eval and Function) and top-level await, not Node.js or a browser. Globals do not persist between cells. Module imports, filesystem and network APIs are unavailable.
- Avoid control characters as placeholders. Never pass literal NUL to exec.

Orchestration:
- Keep related calls in one cell when the script can decide what comes next. Run independent calls concurrently; wait for prerequisites to finish before dependent calls.

Use Code Mode heredocs for multiline commands, embedded scripts, patches and escape-heavy text. Write backticks, backslashes, quotes and \${...} directly in the body without JavaScript escaping or placeholders. Use template literals when JavaScript interpolation is needed.

Use <<'TAG' as a string expression, including in helper arguments. End with the same tag alone, unindented, on a line that does not occur in the body. The final newline is preserved.

const cmd = <<'HDOC_SH'
python3 - <<'PY'
print('Run \`npm install\` before \${action}.\\n')
PY
HDOC_SH

await tools.exec({command: cmd});
// ...

await tools.apply_patch(<<'HDOC_PATCH'
*** Begin Patch
*** Add File: example.md
+Run \`npm test\` before \${action}.
*** End Patch
HDOC_PATCH
);

Tool calls:
- tools.NAME(input) returns an awaitable. Input must match the tool's inputSchema; only parameterless tools accept omitted input.
- For light text processing, use JS split/match, filter/map, Set for deduplication and Map or reduce for grouped totals. Observe only the needed output.
- Optional: for await (const e of tools.NAME.stream(input)) { ... } yields {type:'data', data} events, then {type:'result', result}. exec streams {channel, text} chunks during its initial wait. Chunks may split lines. Don't double-count final output. Breaking doesn't cancel the call.
- Results use the MAR envelope: { content?: string, data?: unknown, images?: Array<{mimeType:string,dataBase64:string,url?:string,urlExpiresAt?:number}>, truncated?: boolean }. Redundant JSON content is omitted when it exactly renders data; independent rendered text remains in content.
- A cell cannot finish successfully with unconsumed tool calls or pending operations.
- Tool execution errors reject with code/message. A failed cell preserves already emitted output alongside its status and error; completed tool effects are not rolled back.
- Call a known tool by name without searching first. Use tools.tool_search when you need its schema.

Built-in namespaces:
- observe.result(result) shows the original tool output or caught tool error.
- observe.text(value) emits text/JSON; label source excerpts with paths and line numbers. observe.image(image) emits one image (e.g. \`observe.image(r.images[0])\`) and requires image input support. Both show the full tool output when passed an original result; pass a field or derived value for partial output.
- Observations are returned in registration order; registering one does not trigger a new model request. JavaScript return values are not emitted as observations.
- state.get(key), state.has(key), state.set(key, value), state.delete(key), state.keys() access bounded session state with nonempty string keys and JSON values or self-contained JavaScript functions. Functions are restored from source without preserving closures. get returns a JSON copy, a cell-local function, or undefined if the key is missing. Writes are visible in the current cell and commit atomically only on success; failed or cancelled cells discard them. keys returns a snapshot from least to most recently used without changing the order. State persists across turns and compaction. At key capacity, new keys replace the least recently used ones.
- await cell.sleep(ms) performs a cancellable delay; ms is an integer from 0 to ${limits.codeSleepMaxMs}.
- cell.yield_control(): void lets the outer wait return with accumulated output while the cell continues running.
- Optionally start source with // @options: {"yieldMs": ${limits.defaultYieldMs}}. yieldMs defaults to ${limits.defaultYieldMs} ms and controls this call's wait window (0..${limits.maxYieldMs}), not nested tool timeouts or wait windows. ${cellWaitDescription} A running result includes a cellId for code_exec_wait.
- waitOutcome separates snapshot, completion, timeout, and yield from the cell status. A foreground steer returns interrupted with reason=steer without stopping the cell or its internal tool waits.
- Registered cells are Session warm resources: ending or cancelling the model Execution cancels its wait, not the cell. Host cleanup or explicit termination stops the cell.`,
  inputMode: 'freeform',
  inputSchema: {
    type: 'object',
    properties: {
      code: { type: 'string', description: 'JavaScript source for orchestrating tool calls.' }
    },
    required: ['code'],
    additionalProperties: false
  },
  allowedCallers: ['direct'],
  parallelSafety: 'safe'
};

export const codeExecWaitToolDefinition: ClientToolDefinition = {
  name: 'code_exec_wait',
  description:
    'Wait for a retained cell in the current Session. Poll returns only new output or a bounded terminal snapshot marked cached on repeat reads. Ending the wait does not stop the cell; on steer, waitOutcome is interrupted with reason=steer. Cells do not survive Host restart. Call directly.',
  inputSchema: {
    type: 'object',
    properties: {
      cellId: {
        type: 'string',
        description:
          'Copy the complete cellId returned by code_exec (c_ followed by 12 lowercase hex characters). Never use a processId (p_); use exec_wait for processes.'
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
        description: 'Defaults to poll. Use cancel to stop the cell and wait for cleanup.'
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
    (tool) => tool.name === 'code_exec' && allowsToolCaller(tool, 'direct')
  );
  const direct = tools
    .filter((tool) => allowsDirectTool(tool, codeModeEnabled))
    .map(stableToolDefinition);
  if (!codeModeEnabled) return direct;
  const programmatic = orderToolDefinitions(
    residentTools.filter((tool) => allowsToolCaller(tool, 'programmatic'))
  );
  // The resident directory is already scoped by code_exec; keep caller hints on standalone discovery.
  const directory = JSON.stringify(
    programmatic.map((tool) => projectProgrammaticTool(tool, { includeCallerHint: false }))
  );
  if (Buffer.byteLength(directory) > 48 * 1024)
    throw new AgentError(
      'MAR_AGENT_TOOL_EXPOSURE_LIMIT',
      'Programmatic tool directory is too large.'
    );
  return direct.map((tool) =>
    tool.name === 'code_exec'
      ? {
          ...tool,
          description: `${codeModeToolDefinition.description}\nProgrammatic tools: ${directory}`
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

function quickjsWorkerAssets() {
  // Resolve before spawning: sandbox mounts include resolved dependency roots, not the Host's symlinks.
  const core = import.meta.resolve('quickjs-emscripten-core');
  // Both src and dist resolve the same pinned runtime. Mount only its files, not the build recipe.
  const variant = new URL('../../../vendor/quickjs/runtime/index.mjs', import.meta.url).href;
  const ffi = pathToFileURL(createRequire(core).resolve('@jitl/quickjs-ffi-types')).href;
  const dependencyRoot = (url: string) => {
    const root = dirname(dirname(fileURLToPath(url)));
    // pnpm's sibling dependencies are symlinks; keep the package-local node_modules tree visible.
    return root.includes(`${sep}.pnpm${sep}`) ? dirname(dirname(root)) : root;
  };
  return {
    entry: fileURLToPath(new URL('./worker.js', import.meta.url)),
    core,
    variant,
    runtimeDirectories: [
      ...new Set([
        fileURLToPath(new URL('.', import.meta.url)),
        fileURLToPath(new URL('../input-diagnostics/', import.meta.url)),
        fileURLToPath(new URL('../../shared/streams/', import.meta.url)),
        dependencyRoot(core),
        dirname(fileURLToPath(variant)),
        dependencyRoot(ffi)
      ])
    ]
  };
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
  readonly #pool?: WorkerPool;
  readonly #worker = quickjsWorkerAssets();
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
    ) => Promise<void>,
    private readonly canPoolWorker?: (request: LocalProcessSpawnRequest) => boolean
  ) {
    if (canPoolWorker) this.#pool = new WorkerPool();
  }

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
    await this.#pool?.dispose(sessionId);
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
      if (tool.name === 'code_exec') continue;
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
    const { state = [], stateRecency, listedTools } = context.codeMode!;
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
      owner: { sessionId: context.sessionId, executionId: context.executionId },
      signal: context.signal
    };
    const pool = this.canPoolWorker?.(request) ? this.#pool : undefined;
    const lease = pool ? randomUUID() : undefined;
    let child = pool?.take(request);
    if (!child) {
      this.#pool?.trim(this.#active.size);
      context.signal.throwIfAborted();
      child = await this.executor.spawn(request);
    }
    const text = new BoundedTextOutput(limits.codeMaxOutputBytes);
    const images: NonNullable<ToolExecutionResult['images']>[number][] = [];
    const observations: CodeObservation[] = [];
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
    let reusable = false;
    let released = false;
    const { promise: terminal, resolve: finished } = Promise.withResolvers<void>();
    let stateMutations: CodeModeStateMutation[] = [];
    let stateTouches: string[] = [];
    let failure: unknown;
    let stderr = '';
    let buffered = '';
    const decoder = new StringDecoder('utf8');
    const seen = new Set<number>();
    const pending = new Set<Promise<void>>();
    const { promise: exit, resolve: exited } = Promise.withResolvers<void>();
    const fail = (error: unknown) => {
      if (failure === undefined) failure = error;
      if (!controller.signal.aborted) controller.abort(error);
    };
    let stopping: Promise<void> | undefined;
    const stop = () => (stopping ??= this.signalProcessTree(child, 'SIGKILL'));
    const abort = () => {
      if (failure === undefined) failure = context.signal.reason;
      void stop().catch((error) => {
        failure ??= error;
      });
    };
    context.signal.addEventListener('abort', abort, { once: true });
    // A producer must never wait for guest consumption while holding a scheduler barrier.
    // Bound both queued bytes and small frames across all streams; never drop data silently.
    const streams = new Set<number>();
    let streamBytes = 0;
    let streamFrames = 0;
    const write = (message: object, stream = false) => {
      context.signal.throwIfAborted();
      const frame = JSON.stringify(lease ? { ...message, lease } : message) + '\n';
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
      if (lease && frame.lease !== lease)
        throw new AgentError('MAR_AGENT_CODE_PROTOCOL_ERROR', 'Unexpected cell lease.');
      if (complete)
        throw new AgentError(
          'MAR_AGENT_CODE_PROTOCOL_ERROR',
          'Code Mode sent data after completion.'
        );
      if (frame.kind === 'observe' && frame.observation && typeof frame.observation === 'object') {
        const value = frame.observation as Record<string, unknown>;
        if (observations.length >= 4096)
          throw new AgentError('MAR_AGENT_TOOL_OUTPUT_LIMIT', 'Too many Code Mode observations.');
        const addImage = (raw: unknown) => {
          if (!context.codeMode?.supportsImages)
            throw new AgentError(
              'MAR_AGENT_INPUT_CAPABILITY_UNSUPPORTED',
              'The current model cannot receive image observations.'
            );
          const image = parseImage(raw);
          const index = images.length;
          images.push(image);
          output?.image(image);
          return index;
        };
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
          const indices = original.result.images?.map(addImage);
          const data = [
            'exec',
            'exec_wait',
            'apply_patch',
            'todo',
            'todo_read',
            'todo_write',
            'agent_start',
            'agent_wait',
            'agent_message',
            'agent_cancel'
          ].includes(original.source.toolName)
            ? original.result.data
            : undefined;
          observation = {
            type: 'tool_result',
            id: newObservationId(),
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
            (original.source.toolName === 'exec' || original.source.toolName === 'exec_wait') &&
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
        } else if (value.type === 'image') {
          observation = {
            type: 'value',
            id: newObservationId(),
            format: 'image',
            value: '',
            imageIndices: [addImage(value.value)]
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
          try {
            if (frame.name === 'code_exec' || !available.has(frame.name as string))
              throw new AgentError(
                'MAR_AGENT_TOOL_NOT_AVAILABLE',
                'The requested nested tool is unavailable.'
              );
            if (frame.stream === true) streams.add(id);
            const rawOutput = await invoke({
              name: frame.name as string,
              arguments: frame.arguments,
              callId: source.callId,
              ...(frame.stream === true ? { onData: (data: unknown) => publish(id, data) } : {})
            }).finally(() => streams.delete(id));
            const { resultExtensions, calls: retainedCalls, ...output } = rawOutput;
            if (source.toolName === 'code_exec_wait')
              for (const nested of retainedCalls ?? []) {
                if (nested.toolName === THOUGHT_TOOL_NAME && nested.status === 'completed')
                  recordCall(nested);
              }
            toolResults.set(operationId, { source, outcome: 'completed', result: output });
            recordCall({
              ...source,
              status: 'completed',
              ...(resultExtensions ? { resultExtensions } : {}),
              result: {
                content: '',
                truncated: output.truncated === true,
                data: [
                  'apply_patch',
                  'todo',
                  'todo_read',
                  'todo_write',
                  'agent_start',
                  'agent_wait',
                  'agent_message',
                  'agent_cancel'
                ].includes(source.toolName)
                  ? output.data
                  : undefined
              }
            });
            const { eventData: _eventData, ...guestOutput } = output;
            const { content, ...structured } = guestOutput;
            const projected =
              output.data !== undefined && content === JSON.stringify(output.data)
                ? structured
                : guestOutput;
            await write({ id, ok: true, output: projected });
          } catch (error) {
            // Serialization/transport failures cannot undo an already completed tool call.
            if (toolResults.get(operationId)?.outcome === 'completed') throw error;
            if (context.signal.aborted) return;
            const diagnostic = describeAgentError(error, 'MAR_AGENT_HOST_OPERATION_FAILED');
            const data = structuredToolFailureData(source.toolName, error);
            recordCall({
              ...source,
              status: 'failed',
              ...(failedToolResultExtensions(error)
                ? { resultExtensions: failedToolResultExtensions(error)! }
                : {}),
              error: { code: diagnostic.code, message: diagnostic.message }
            });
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
                message: diagnostic.message
              }
            });
          }
        })().catch(fail);
        pending.add(job);
        void job.finally(() => pending.delete(job));
      } else if (frame.kind === 'done') {
        // Child completion cannot undo Host tool effects from calls it did not await.
        if (pending.size)
          throw new AgentError(
            'MAR_AGENT_CODE_INCOMPLETE',
            'Code Mode returned with unawaited tool calls; completed operations are not rolled back.'
          );
        stateMutations = parseCodeModeStateMutations(frame.stateMutations);
        stateTouches = parseCodeModeTouches(frame.stateTouches);
        complete = true;
        reusable = !!pool && frame.reusable === true;
        finished();
      } else if (frame.kind === 'error' && typeof frame.message === 'string') {
        throw new AgentError(
          typeof frame.code === 'string' ? frame.code.slice(0, 128) : 'MAR_AGENT_CODE_FAILED',
          frame.message.slice(0, 4096)
        );
      } else
        throw new AgentError('MAR_AGENT_CODE_PROTOCOL_ERROR', 'Code Mode sent an invalid message.');
    };
    const onData = (chunk: Buffer) => {
      if (context.signal.aborted) return;
      try {
        transportBytes += chunk.length;
        if (
          transportBytes > limits.codeMaxTransportBytes ||
          Buffer.byteLength(buffered) + chunk.length > limits.codeMaxFrameBytes
        )
          throw new AgentError(
            'MAR_AGENT_TOOL_OUTPUT_LIMIT',
            'Code Mode exceeded its message transfer limit.'
          );
        buffered += decoder.write(chunk);
        let end: number;
        while ((end = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, end);
          buffered = buffered.slice(end + 1);
          let frame: unknown;
          try {
            frame = JSON.parse(line);
          } catch {
            throw new AgentError('MAR_AGENT_CODE_PROTOCOL_ERROR', 'Code Mode sent invalid JSON.');
          }
          if (!frame || typeof frame !== 'object' || Array.isArray(frame))
            throw new AgentError(
              'MAR_AGENT_CODE_PROTOCOL_ERROR',
              'Code Mode sent an invalid message.'
            );
          receive(frame as Record<string, unknown>);
        }
      } catch (error) {
        fail(error);
      }
    };
    const onStderr = (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(0, 4096);
    };
    const onInputError = (error: Error) => {
      if (!complete) fail(error);
    };
    const onError = (error: Error) => {
      fail(error);
      exited();
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (code !== 0 && !complete && failure === undefined)
        failure = new AgentError(
          'MAR_AGENT_CODE_FAILED',
          `Code Mode exited with ${signal ?? code}. ${stderr}`.trim()
        );
      exited();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onStderr);
    child.stdin.on('error', onInputError);
    child.once('error', onError);
    child.once('exit', onExit);
    try {
      if (context.signal.aborted) abort();
      else
        await write({
          ...program,
          tools: [...available],
          listedTools,
          parameterlessTools,
          state,
          stateRecency,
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
      await Promise.race([exit, terminal]);
      const permissionStop = context.codeMode?.permissionStop?.();
      if (permissionStop) throw new ToolPermissionStopError(permissionStop);
      if (failure !== undefined) throw failure;
      if (!complete)
        throw new AgentError(
          'MAR_AGENT_CODE_INCOMPLETE',
          'Code Mode exited without a completion message.'
        );
      if (stateMutations.length || stateTouches.length)
        await context.codeMode!.commitState?.(stateMutations, stateTouches);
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
        ...(images.length ? { images } : {})
      };
      if (
        reusable &&
        failure === undefined &&
        !buffered &&
        !stderr &&
        !context.signal.aborted &&
        pool?.release(request, child)
      ) {
        // Detach this lease synchronously before any subsequent cell can claim it.
        child.stdout.off('data', onData);
        child.stderr.off('data', onStderr);
        child.stdin.off('error', onInputError);
        child.off('error', onError).off('exit', onExit);
        released = true;
      }
      return result;
    } finally {
      context.signal.removeEventListener('abort', abort);
      controller.abort(new AgentError('MAR_AGENT_CODE_CANCELLED', 'Code Mode cell has ended.'));
      if (!released) {
        await stop();
        await exit;
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }
      await Promise.allSettled(pending);
    }
  }
}

function parseImage(value: unknown): NonNullable<ToolExecutionResult['images']>[number] {
  const invalid = () =>
    new AgentError(
      'MAR_AGENT_IMAGE_FORMAT_UNSUPPORTED',
      'Code Mode image must contain valid PNG, JPEG or WebP base64 with matching MIME.'
    );
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const image = value as Record<string, unknown>;
  if (
    Object.keys(image).some(
      (key) =>
        !['mimeType', 'dataBase64', 'url', 'urlExpiresAt', 'resourceId', 'byteSize'].includes(key)
    ) ||
    typeof image.mimeType !== 'string' ||
    (image.resourceId !== undefined &&
      (typeof image.resourceId !== 'string' || !/^[a-f0-9]{64}$/u.test(image.resourceId))) ||
    (image.byteSize !== undefined &&
      (!Number.isSafeInteger(image.byteSize) || (image.byteSize as number) <= 0)) ||
    (image.url !== undefined && !isModelImageUrl(image.url)) ||
    (image.urlExpiresAt !== undefined &&
      (typeof image.urlExpiresAt !== 'number' ||
        !Number.isSafeInteger(image.urlExpiresAt) ||
        image.urlExpiresAt <= 0))
  )
    throw invalid();
  if (image.dataBase64 === undefined && isModelImageUrl(image.url))
    return {
      mimeType: image.mimeType,
      url: image.url,
      ...(image.urlExpiresAt === undefined ? {} : { urlExpiresAt: image.urlExpiresAt as number }),
      ...(typeof image.resourceId === 'string' ? { resourceId: image.resourceId } : {}),
      ...(typeof image.byteSize === 'number' ? { byteSize: image.byteSize } : {})
    };
  if (
    typeof image.dataBase64 !== 'string' ||
    image.dataBase64.length === 0 ||
    image.dataBase64.length > Math.ceil(limits.viewImageMaxBytes / 3) * 4 ||
    image.dataBase64.length % 4 !== 0
  )
    throw invalid();
  const bytes = Buffer.from(image.dataBase64, 'base64');
  if (
    bytes.length > limits.viewImageMaxBytes ||
    bytes.toString('base64') !== image.dataBase64 ||
    detectImageMime(bytes) !== image.mimeType
  )
    throw invalid();
  return {
    mimeType: image.mimeType,
    dataBase64: image.dataBase64,
    ...(typeof image.resourceId === 'string' ? { resourceId: image.resourceId } : {}),
    ...(typeof image.byteSize === 'number' ? { byteSize: image.byteSize } : {}),
    ...(image.url === undefined ? {} : { url: image.url }),
    ...(image.urlExpiresAt === undefined ? {} : { urlExpiresAt: image.urlExpiresAt })
  };
}
