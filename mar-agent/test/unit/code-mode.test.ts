import { directoryBlock, directoryText, toolDirectory } from './support/code-mode-directory.js';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LocalAgentHost,
  type ClientToolDefinition,
  type ToolExecutionContext
} from '../../src/host.js';
import { AgentError, type ToolExecutionResult } from '../../src/index.js';
import {
  CodeModeTool,
  codeModeToolDefinition,
  codeExecWaitToolDefinition,
  projectCodeModeTools,
  projectCodeModeSearchResult
} from '../../src/tools/code-mode/index.js';
import { applyPatchToolDefinition } from '../../src/tools/local/apply-patch.js';
import { allowsToolCaller, toolCallers } from '../../src/tools/callers.js';
import { BUILTIN_TOOL_DEFINITIONS } from '../../src/tools/registry.js';
import { execToolDefinition } from '../../src/tools/local/exec.js';
import { readToolDefinition } from '../../src/tools/local/read.js';
import {
  projectPermissionTool,
  projectResidentPermissionTool
} from '../../src/tools/permissions.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import { WorkspacePathResolver } from '../../src/tools/shared/path-resolver.js';
import {
  directLocalProcessExecutor,
  signalProcessTree
} from '../../src/host/local-process-executor.js';
import { TOOL_EXECUTION_LIMITS } from '../../src/tools/execution-limits.js';

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'mar-code-mode-'));
  roots.push(home);
  const workspace = join(home, 'workspace');
  await mkdir(workspace);
  return { home, workspace };
}
function context(signal = new AbortController().signal): ToolExecutionContext {
  return {
    mode: 'run',
    signal,
    sessionId: 'session',
    executionId: 'execution',
    codeMode: {
      tools: [
        {
          name: 'read_value',
          description: 'Read a value.',
          allowedCallers: ['direct', 'programmatic'],
          parallelSafety: 'safe',
          inputSchema: { type: 'object' }
        }
      ],
      invoke: async (call) => ({ content: String((call.arguments as { value: number }).value) })
    }
  };
}

function observedValues(result: Pick<ToolExecutionResult, 'observations'>): string[] {
  return (result.observations ?? []).flatMap((observation) =>
    observation.type === 'value' && observation.format !== 'image' ? [observation.value] : []
  );
}

function observedText(result: Pick<ToolExecutionResult, 'observations'>): string {
  return observedValues(result).join('\n');
}

function expectCellEnvelope(result: ToolExecutionResult, status: 'completed') {
  expect(JSON.parse(result.content)).toMatchObject({
    cellId: expect.any(String),
    status,
    observations: expect.any(Array)
  });
  expect(result.data).toMatchObject({ cellId: expect.any(String), status });
}

describe('QuickJS Code Mode', () => {
  it('accepts structured activity through the local host without evaluating the description', async () => {
    const { home, workspace } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    try {
      const result = await host.executeTool(
        {
          name: 'run_code',
          arguments: { activity: 'Inspect the result', code: 'observe.text(42)' }
        },
        context()
      );
      expect(observedValues(result)).toEqual(['42']);
      expect(result.content).not.toContain('Inspect the result');
      const onExecutionSource = vi.fn();
      const wait = await host.executeTool(
        {
          name: 'run_code_wait',
          arguments: { cellId: (result.data as { cellId: string }).cellId }
        },
        { ...context(), executionId: 'another', onExecutionSource }
      );
      expect(onExecutionSource).toHaveBeenCalledWith(
        expect.objectContaining({ activity: 'Inspect the result' })
      );
      expect(wait.eventData).toMatchObject({ executionSource: { activity: 'Inspect the result' } });
      expect(wait.content).not.toContain('Inspect the result');
      const long = await host.executeTool(
        { name: 'run_code', arguments: { activity: 'x'.repeat(241), code: 'observe.text(1)' } },
        context()
      );
      expect(long.eventData).toMatchObject({
        executionSource: { activity: 'x'.repeat(239) + '…' }
      });
    } finally {
      await host.dispose();
    }
  });

  it.each([
    ['line', '\u2028'],
    ['paragraph', '\u2029'],
    ['literal escape', '\\u2028\\u2029']
  ])('preserves separators in worker replies without replay: %s', async (_label, separator) => {
    const { home, workspace } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const input = context();
    const text = 'left' + separator + '🌏' + separator + 'right';
    const invoke = vi.fn(async () => ({ content: text, data: { text } }));
    input.codeMode!.invoke = invoke;
    try {
      const result = await host.executeTool(
        {
          name: 'run_code',
          arguments:
            'const r = await tools.read_value({value:1}); observe.text(r.content); observe.text(r.data.text);'
        },
        input
      );
      expect(observedValues(result)).toEqual([text, text]);
      expect(invoke).toHaveBeenCalledOnce();
    } finally {
      await host.dispose();
    }
  });

  it('keeps Unicode separators in the initial heredoc frame and parallel tool calls', async () => {
    const { home, workspace } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const text = 'one\u2028two\u2029three\n';
    try {
      const result = await host.executeTool(
        {
          name: 'run_code',
          arguments: [
            "const body = <<'END'",
            text + 'END',
            'const out=await Promise.all([body,"other"].map(value=>tools.read_value({value})));',
            'for(const r of out) observe.text(r.content);'
          ].join('\n')
        },
        context()
      );
      expect(observedValues(result)).toEqual([text, 'other']);
    } finally {
      await host.dispose();
    }
  });
  it('normalizes omitted and undefined inputs for the bound parameterless tools', async () => {
    const { home, workspace } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const input = context();
    const empty = { type: 'object', properties: {}, additionalProperties: false };
    const tool = { ...input.codeMode!.tools[0]!, name: 'empty', inputSchema: empty };
    input.codeMode!.tools = [
      tool,
      {
        ...tool,
        name: 'annotated',
        inputSchema: { ...empty, required: [], title: 'Empty', description: 'No parameters.' }
      },
      projectPermissionTool({ ...tool, name: 'projected' })
    ];
    const invoke = vi.fn(input.codeMode!.invoke);
    input.codeMode!.invoke = invoke;
    try {
      await host.executeTool(
        {
          name: 'run_code',
          arguments: `await tools.empty(); await tools.empty(undefined); await tools.empty({});
            await tools.annotated(); await tools.projected();`
        },
        input
      );
      expect(invoke.mock.calls.map(([call]) => [call.name, call.arguments])).toEqual([
        ['empty', {}],
        ['empty', {}],
        ['empty', {}],
        ['annotated', {}],
        ['projected', {}]
      ]);
    } finally {
      await host.dispose();
    }
  });

  it('rejects omitted input for other tools even when a parameterless tool is bound', async () => {
    const { home, workspace } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const input = context();
    const empty = { type: 'object', properties: {}, additionalProperties: false };
    const tool = input.codeMode!.tools[0]!;
    input.codeMode!.tools = [
      { ...tool, name: 'empty', inputSchema: empty },
      { ...tool, name: 'open', inputSchema: { type: 'object' } },
      {
        ...tool,
        name: 'optional',
        inputSchema: { ...empty, properties: { value: { type: 'string' } } }
      },
      { ...tool, name: 'required', inputSchema: { ...empty, required: ['value'] } },
      { ...tool, name: 'constrained', inputSchema: { ...empty, minProperties: 1 } },
      { ...tool, name: 'composed', inputSchema: { ...empty, anyOf: [{}] } },
      { ...tool, name: 'reference', inputSchema: { ...empty, $ref: '#/$defs/input' } },
      { ...tool, name: 'freeform', inputSchema: empty, inputMode: 'freeform' }
    ];
    const invoke = vi.fn(async () => ({ content: 'unexpected' }));
    input.codeMode!.invoke = invoke;
    try {
      const result = await host.executeTool(
        {
          name: 'run_code',
          arguments: `for (const name of ['open', 'optional', 'required', 'constrained', 'composed', 'reference', 'freeform']) {
            try { await tools[name](); } catch (error) { observe.text(name + ':' + error.code); }
          }`
        },
        input
      );
      expect(observedValues(result)).toEqual(
        ['open', 'optional', 'required', 'constrained', 'composed', 'reference', 'freeform'].map(
          (name) => `${name}:MAR_AGENT_TOOL_INPUT_INVALID`
        )
      );
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
  });

  it('omits undefined object properties from tool inputs while keeping state and non-text bridges strict', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      undefined,
      directLocalProcessExecutor,
      signalProcessTree
    );
    const input = context();
    const invoke = vi.fn(async () => ({ content: 'original' }));
    input.codeMode!.invoke = invoke;
    try {
      const result = await runner.execute(
        'observe.result(await tools.read_value({ value: 1, optional: undefined, "": undefined, nested: { omitted: undefined }, items: [{ omitted: undefined, value: 2 }] }));',
        input
      );
      expect(invoke).toHaveBeenCalledWith(
        expect.objectContaining({ arguments: { value: 1, nested: {}, items: [{ value: 2 }] } }),
        expect.anything()
      );
      expect(result.observations?.[0]).toMatchObject({
        type: 'tool_result',
        result: { content: 'original' }
      });
      invoke.mockClear();
      input.codeMode!.supportsImages = true;
      for (const source of [
        'await tools.read_value(undefined);',
        'await tools.read_value({ values: [undefined] });',
        'state.set("invalid", { omitted: undefined });',
        'observe.result({ images: [] });'
      ])
        await expect(runner.execute(source, input)).rejects.toMatchObject({
          code: 'MAR_AGENT_TOOL_INPUT_INVALID'
        });
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      await runner.dispose();
    }
  });

  it('observes optional derived fields after a tool call without replaying it or changing its original result', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      undefined,
      directLocalProcessExecutor,
      signalProcessTree
    );
    const input = context();
    const original = { content: 'running', data: { status: 'running', stdout: 'progress' } };
    const invoke = vi.fn(async () => original);
    input.codeMode!.invoke = invoke;
    try {
      const result = await runner.execute(
        `
        const r = await tools.read_value({ value: 1 });
        observe.result(r);
        observe.text({ ...r.data, exitCode: r.data.exitCode, stderr: r.data.stderr });
      `,
        input
      );
      expect(result.data).toMatchObject({ toolCalls: 1, outputDroppedBytes: 0 });
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(result.observations).toEqual([
        expect.objectContaining({
          type: 'tool_result',
          source: expect.objectContaining({ toolName: 'read_value', input: { value: 1 } }),
          result: expect.objectContaining({ content: original.content })
        }),
        expect.objectContaining({
          type: 'value',
          format: 'json',
          value: '{"status":"running","stdout":"progress"}'
        })
      ]);
      expect(original.data).toEqual({ status: 'running', stdout: 'progress' });
    } finally {
      await runner.dispose();
    }
  });

  it('does not terminate an awaited Host tool after the former cell wall deadline', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      undefined,
      directLocalProcessExecutor,
      signalProcessTree
    );
    const input = context();
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    let toolSignal!: AbortSignal;
    input.codeMode!.invoke = async (_call, signal) => {
      toolSignal = signal;
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        release = () => {
          signal.removeEventListener('abort', abort);
          resolve();
        };
        signal.addEventListener('abort', abort, { once: true });
        entered();
      });
      return { content: 'completed after a long wait' };
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const execution = runner.execute('observe.result(await tools.read_value({}));', input).then(
      (result) => ({ result }),
      (error: unknown) => ({ error })
    );
    try {
      await ready;
      await vi.advanceTimersByTimeAsync(TOOL_EXECUTION_LIMITS.codeTimeoutMs + 1);
      expect(toolSignal.aborted).toBe(false);
      release();
      expect(await execution).toMatchObject({
        result: {
          observations: [
            {
              type: 'tool_result',
              outcome: 'completed',
              result: { content: 'completed after a long wait' }
            }
          ]
        }
      });
    } finally {
      release?.();
      await runner.dispose();
      await execution;
    }
  });
  it.each([
    {
      result: { content: '{"value":7}', data: { value: 7 }, truncated: true }
    },
    {
      result: { content: 'Independent instructions', data: { path: 'skill.md' } }
    },
    { result: { content: 'Text only' } }
  ])(
    'observes the complete original programmatic result without duplicating its envelope: $result.content',
    async ({ result }) => {
      const { workspace } = await fixture();
      const runner = new CodeModeTool(
        new WorkspacePathResolver(workspace),
        undefined,
        directLocalProcessExecutor,
        signalProcessTree
      );
      const input = context();
      input.codeMode!.invoke = async () => result;
      try {
        const output = await runner.execute('observe.text(await tools.read_value({}));', input);
        expect(output.observations).toHaveLength(1);
        expect(output.observations?.[0]).toMatchObject({
          type: 'tool_result',
          source: { toolName: 'read_value' },
          outcome: 'completed',
          result: { content: result.content, truncated: result.truncated === true }
        });
        expect(output.content).not.toContain('program source');
      } finally {
        await runner.dispose();
      }
    }
  );

  it('describes the guest runtime, helper bindings and MAR envelopes without transport instructions', () => {
    const description = codeModeToolDefinition.description;
    for (const removed of [
      'catalog.tools',
      'split/match',
      'Run independent calls concurrently',
      'Promise.all',
      'sequential await',
      'Examples (',
      'observe.result(patched)',
      'result.data.results[0].text'
    ])
      expect(description).not.toContain(removed);
    expect(description).toContain('process results in JavaScript');
    expect(description).toContain('use result fields as inputs to other tools in the same cell');
    expect(description).toContain('emit selected values');
    expect(description).toContain('returns an awaitable');
    expect(description).toContain('unconsumed tool calls or pending operations');
    expect(description).not.toContain(
      'A good Code Mode cell should perform meaningful computation'
    );
    expect(description).not.toMatch(/freeform|JSON input|JSON wrapper|markdown code fence/iu);
    for (const method of ['observe.result', 'observe.text']) expect(description).toContain(method);
    expect(description).not.toContain('String.raw');
    expect(description).toContain('restricted ECMAScript context');
    expect(description).toContain('not Node.js or a browser');
    expect(description).toContain('Module imports, filesystem and network APIs are unavailable');
    expect(description).not.toContain('restricted QuickJS runtime');
    expect(description).toContain('shows the original tool output or caught tool error');
    expect(description).toContain('registering one does not trigger a new model request');
    expect(description).toContain('JavaScript return values are not emitted as observations');
    expect(description).toContain('persistent Session REPL');
    expect(description).toContain('top-level variables and functions by name');
    expect(description).toContain('without redefining them');
    expect(description).toContain('You can redeclare them');
    expect(description).toContain('Assignments and object edits');
    expect(description).toContain('initialized bindings can remain');
    expect(description).toContain('JSON values and standalone functions carry over');
    expect(description).toContain(
      'cannot retain private variables from enclosing functions across cells'
    );
    expect(description).toContain('two methods only');
    expect(description).not.toMatch(/state\.|Globals do not persist|observe\.json/u);
    expect(description).not.toContain('this in a regular function');
    expect(description).toContain('cell.yield_control(): void');
    expect(description).not.toContain('await cell.yield_control()');
    expect(description).toContain('Tool execution errors reject');
    expect(description).toContain('completed tool effects are not rolled back');
    expect(description).not.toContain('maxOutputTokens');
    expect(codeExecWaitToolDefinition.inputSchema.properties).not.toHaveProperty('maxOutputTokens');
    expect(description).toContain('yieldMs');
    expect(description).toContain('cancellable delay');
    for (const internal of [
      '1 MiB',
      '128 calls',
      '120 seconds',
      'memory',
      'execution budget',
      'deadline'
    ])
      expect(description).not.toContain(internal);
    expect(description).not.toContain('observe.image');
    for (const unsupported of ['ALL_TOOLS', 'generatedImage(', 'store(', 'load('])
      expect(description).not.toContain(unsupported);
    expect(applyPatchToolDefinition.description).toContain('data.files');
    expect(applyPatchToolDefinition.description).toContain('data.totals');
    expect(applyPatchToolDefinition.description).not.toContain('resolves on success');
  });

  it('passes Python regex escapes through a nested shell heredoc without JavaScript decoding', async () => {
    const { home, workspace } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    try {
      const ctx = context();
      const invoke = vi.fn(async () => ({ content: 'ok' }));
      ctx.codeMode = { tools: [execToolDefinition], invoke };
      const script = String.raw`python3 - <<'PY'
import re
print(re.search(r'\b(\d+)\.\1\b', '42.42'))
PY
`;
      const code = `await tools.run_command({command: <<'SH'
${script}SH
});`;
      await host.executeTool({ name: 'run_code', arguments: code }, ctx);
      expect(invoke).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'run_command', arguments: { command: script } }),
        expect.any(AbortSignal)
      );
    } finally {
      await host.dispose();
    }
  });

  it('runs the patch example from the tool description with literal backticks and interpolation', async () => {
    const { home, workspace } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    try {
      const ctx = context();
      ctx.codeMode = {
        tools: [applyPatchToolDefinition],
        invoke: (call, signal) => host.executeTool(call, { ...ctx, signal })
      };
      const description = codeModeToolDefinition.description;
      expect(description).toContain('Use Code Mode heredocs');
      const patch = description.match(
        /^const patch = <<'HDOC_PATCH'[\s\S]*?^HDOC_PATCH\nawait tools[.]apply_patch[(]patch[)];/mu
      );
      expect(patch).not.toBeNull();
      await host.executeTool({ name: 'run_code', arguments: patch![0] }, ctx);
      expect(await readFile(join(workspace, 'example.md'), 'utf8')).toContain(
        'Run `npm test` before ${action}.'
      );
    } finally {
      await host.dispose();
    }
  });

  it('keeps storage policy and workflow advice out of the projected REPL guidance', () => {
    for (const tools of [[], [readToolDefinition]]) {
      const projected = projectCodeModeTools([codeModeToolDefinition], tools)[0]!.description;
      const guidance = projected.split('Programmatic tools:')[0]!;
      expect(guidance).toContain('only what this cell will do');
      expect(guidance).toContain('without redefining them');
      expect(guidance).toContain('private variables');
      expect(guidance).not.toMatch(
        /small JSON|large (?:or .*? )?bindings|least recently used|\bLRU\b|binding limits|define a function once|Keep related calls|observe only what you need/iu
      );
    }
  });

  it('shows a working cross-cell helper only when read is available', async () => {
    const project = (resident: ClientToolDefinition[]) =>
      projectCodeModeTools([codeModeToolDefinition], resident)[0]!.description;
    const description = project([readToolDefinition]);
    expect(project([])).not.toContain('tools.read(');
    const example = description.match(
      /Example: (async function lines[^\n]+\n[^\n]+)\n\s*Later cell: ([^\n]+)/u
    );
    expect(example).toBeTruthy();
    const { home, workspace } = await fixture();
    await mkdir(join(workspace, 'src'));
    await writeFile(
      join(workspace, 'src/main.ts'),
      ['first', ...Array(118).fill('middle'), 'last'].join('\n')
    );
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const input = context();
    input.codeMode = {
      tools: [readToolDefinition],
      invoke: (call, signal) => host.executeTool(call, { ...input, signal })
    };
    try {
      for (const [index, marker] of ['first', 'last'].entries()) {
        const result = await host.executeTool(
          { name: 'run_code', arguments: example![index + 1]! },
          input
        );
        expect(result.observations).toMatchObject([
          {
            type: 'value',
            value: expect.stringContaining(marker)
          }
        ]);
      }
    } finally {
      await host.dispose();
    }
  });

  it('shows where to find selectable output in the programmatic tool directory', () => {
    const projected = projectCodeModeTools(BUILTIN_TOOL_DEFINITIONS);
    const description = projected.find((tool) => tool.name === 'run_code')!.description;
    const directory = toolDirectory(description);
    const byName = new Map(directory.map((tool) => [tool.name, tool.description]));

    expect(byName.get('read')).toContain('data.results[].content');
    expect(byName.get('read')).toContain('data.results[].text');
    for (const name of ['run_command', 'run_command_wait']) {
      expect(byName.get(name)).toContain('data.stdout');
      expect(byName.get(name)).toContain('data.stderr');
      expect(byName.get(name)).toContain('data.exitCode');
    }
    expect(byName.get('view_image')).toContain('images[0]');
    expect(byName.get('view_image')).toContain('data.width');
    expect(byName.get('view_image')).toContain('data.height');
  });

  it('observes parallel reads and applies a patch after reading its precondition', async () => {
    const { home, workspace } = await fixture();
    await writeFile(join(workspace, 'a.txt'), 'a-evidence\n');
    await writeFile(join(workspace, 'b.txt'), 'b-evidence\n');
    await writeFile(join(workspace, 'source.txt'), 'original=1\n');
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const input = context();
    input.codeMode = {
      tools: [readToolDefinition, applyPatchToolDefinition],
      invoke: (call, signal) => host.executeTool(call, { ...input, signal })
    };
    try {
      const parallel = await host.executeTool(
        {
          name: 'run_code',
          arguments: `const results = await Promise.all(['a.txt', 'b.txt'].map(path => tools.read({reads: [{path}]})));
            for (const result of results) observe.result(result);`
        },
        input
      );
      expectCellEnvelope(parallel, 'completed');
      const reads = parallel.observations?.filter(
        (observation) => observation.type === 'tool_result'
      );
      expect(reads).toHaveLength(2);
      expect(
        reads?.map(
          (observation) => observation.type === 'tool_result' && observation.source.toolName
        )
      ).toEqual(['read', 'read']);
      expect(reads?.[0]?.type === 'tool_result' && reads[0].result.content).toContain('a-evidence');
      expect(reads?.[1]?.type === 'tool_result' && reads[1].result.content).toContain('b-evidence');
      const patch =
        '*** Begin Patch\n*** Update File: source.txt\n@@\n original=1\n+updated=2\n*** End Patch';
      const sequential = await host.executeTool(
        {
          name: 'run_code',
          arguments: `const read = await tools.read({reads: [{path: 'source.txt'}]});
            if (!read.data.results[0].text.includes('original=1')) throw Error('Unexpected source');
            observe.result(await tools.apply_patch({input: ${JSON.stringify(patch)}}));`
        },
        input
      );
      expectCellEnvelope(sequential, 'completed');
      expect(sequential.observations).toMatchObject([
        {
          type: 'tool_result',
          source: { toolName: 'apply_patch' },
          outcome: 'completed',
          result: { data: { totals: { files: 1 } } }
        }
      ]);
      expect(await readFile(join(workspace, 'source.txt'), 'utf8')).toBe('original=1\nupdated=2\n');
    } finally {
      await host.dispose();
    }
  });

  it('does not expose console, Node, network, binary or shared-memory globals', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    const globals = [
      'console',
      'global',
      'process',
      'require',
      'module',
      'Buffer',
      'fetch',
      'WebSocket',
      'WebAssembly',
      'SharedArrayBuffer',
      'Atomics'
    ];
    try {
      const result = await runner.execute(
        `observe.text(Object.fromEntries(${JSON.stringify(globals)}.map(name => [name, typeof globalThis[name]])));`,
        context()
      );
      expect(JSON.parse(observedText(result))).toEqual(
        Object.fromEntries(globals.map((name) => [name, 'undefined']))
      );
    } finally {
      await runner.dispose();
    }
  });

  it('uses text as the only text output and accepts only supported scalar and JSON values', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    try {
      const output = await runner.execute(
        `observe.text({ ok: true, count: 2 }); observe.text(null); observe.text(17); observe.text(true); observe.text("raw");`,
        context()
      );
      expect(observedText(output)).toBe('{"ok":true,"count":2}\nnull\n17\ntrue\nraw');
      await expect(
        runner.execute(`observe.text({ unsupported: () => 1 });`, context())
      ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
      await expect(
        runner.execute(
          `const circular = {}; circular.self = circular; observe.text(circular);`,
          context()
        )
      ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_FAILED' });
    } finally {
      await runner.dispose();
    }
  });

  it('calls stored functions immediately and as callbacks in a fresh cell without capturing locals', async () => {
    const { home, workspace } = await fixture();
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace });
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    const run = async (code: string) => {
      const input = context();
      input.sessionId = session.id;
      input.codeMode = {
        ...input.codeMode!,
        state: await store.readCodeModeState(session.id),
        commitState: (mutations) =>
          store.commitCodeModeState(session.id, mutations, {
            executionId: 'execution',
            turnId: 'turn'
          })
      };
      return observedText(await runner.execute(code, input));
    };
    try {
      expect(
        await run(`
        { const local = <<'HDOC_OUTER'
not captured
HDOC_OUTER
        state.set('scope', function scope() { return typeof local; }); }
        state.set('read', async (value) => {
          const prefix = <<'HDOC_TEXT'
item
HDOC_TEXT
          return prefix.trim() + (await tools.read_value({ value })).content;
        });
        observe.text([state.get('scope')(), await state.get('read')(1)]);
      `)
      ).toBe('["undefined","item1"]');
      await run(`state.counter = {
        count: 0,
        next: function () { return ++this.count; },
        read: () => state.counter.count
      };`);
      expect(await run('observe.text([state.counter.next(), state.counter.read()]);')).toBe(
        '[1,1]'
      );
      expect(await run('observe.text(state.counter.next()); delete state.counter;')).toBe('2');
      await run('state.n = 2; state.add = x => x + state.n;');
      expect(
        await run(`
        state.n = state.n + 2;
        observe.text([state.n, state.n += 2, state.n++, state.n]);
      `)
      ).toBe('[4,6,6,7]');
      await run('const prefix = "ok"; function format(n){return prefix + n}');
      await store.compact(session.id, { summary: 'Keep the helpers' });
      await store.compact(session.id, { summary: 'Keep them again', automatic: true });
      await expect(
        run(
          'state.debug = {items: [{n: 1, add: x => state.n + x}]}; state.debug.items[0].n++; throw Error("stop");'
        )
      ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_FAILED' });
      await store.compact(session.id, { summary: 'Inspect the stopped cell' });
      expect(
        await run(
          'const {items}=state.debug; observe.text([items[0].n, items[0].add(4)]); delete state.debug;'
        )
      ).toBe('[2,11]');
      expect(await run('observe.text(state.add(2)); delete state.n; delete state.add;')).toBe('9');
      expect(await run('observe.text([format(2),state.keys()])')).toBe(
        '["ok2",["scope","read","format","prefix"]]'
      );
      await expect(
        run(`state.temporary = () => 0; throw new Error('stop');`)
      ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_FAILED' });
      expect(
        await run(`
        if(state.temporary()!==0)throw Error('Missing checkpoint');
        const read = state.get('read');
        observe.text(await Promise.all([2, 3].map(read)));
        state.set('read', '() => 0');
        observe.text([state.get('read'), state.delete('scope'), state.has('scope')]);
      `)
      ).toBe('["item2","item3"]\n["() => 0",true,false]');
    } finally {
      await runner.dispose();
      await store.close();
    }
  });

  it('keeps state on failure and surfaces commit failures', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    const commits: unknown[] = [];
    const input = context();
    input.codeMode = {
      ...input.codeMode!,
      state: [{ key: 'count', value: 1 }],
      commitState: async (mutations) => {
        commits.push(mutations);
        return [{ key: 'count', value: 2 }];
      }
    };
    try {
      const incremented = await runner.execute(
        'state.set("count", state.get("count") + 1); observe.text(state.get("count"));',
        input
      );
      expect(observedText(incremented)).toBe('2');
      expect(commits).toEqual([[{ operation: 'set', key: 'count', value: 2 }]]);

      await expect(
        runner.execute('state.set("count", 3); throw new Error("discard");', input)
      ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_FAILED' });
      expect(commits[1]).toEqual([{ operation: 'set', key: 'count', value: 3 }]);

      input.codeMode!.commitState = async () => {
        throw new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Commit failed.');
      };
      await expect(runner.execute('state.set("count", 4);', input)).rejects.toMatchObject({
        code: 'MAR_AGENT_SESSION_CORRUPT'
      });
    } finally {
      await runner.dispose();
    }
  });

  it.each([
    { source: 'one\r\ntwo', offset: 1, limit: 2, expected: 'one\r\ntwo', utf16: false },
    { source: 'one\ntwo\n', offset: 2, limit: 1, expected: 'two\n', utf16: false },
    { source: '\n', offset: 1, limit: 2, expected: '\n', utf16: false },
    { source: '', offset: 1, limit: 2, expected: '', utf16: false },
    {
      source: '\u3042\r\n\u3044\n',
      offset: 1,
      limit: 2,
      expected: '\u3042\r\n\u3044\n',
      utf16: true
    }
  ])(
    'provides source text without parsing display prefixes: $offset/$limit $utf16 $source',
    async (sample) => {
      const { home, workspace } = await fixture();
      await writeFile(
        join(workspace, 'source.txt'),
        sample.utf16
          ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(sample.source, 'utf16le')])
          : sample.source
      );
      const host = new LocalAgentHost({ homeDirectory: home, workspace });
      const input = context();
      input.codeMode = {
        tools: [readToolDefinition],
        invoke: (call, signal) => host.executeTool(call, { ...input, signal })
      };
      try {
        const output = await host.executeTool(
          {
            name: 'run_code',
            arguments: `
          const result = await tools.read({ reads: [{ path: 'source.txt', offset: ${sample.offset}, limit: ${sample.limit} }] });
          observe.text({ source: result.data.results[0].text, display: result.data.results[0].content });
        `
          },
          input
        );
        expectCellEnvelope(output, 'completed');
        const result = JSON.parse(observedText(output));
        expect(result.source).toBe(sample.expected);
        if (sample.expected) expect(result.display).toMatch(/^\d+\t/);
      } finally {
        await host.dispose();
      }
    }
  );

  it.each([
    { callers: ['direct', 'programmatic'], exposure: undefined, direct: false, programmatic: true },
    { callers: ['direct', 'programmatic'], exposure: 'both', direct: true, programmatic: true },
    { callers: ['direct'], exposure: 'both', direct: true, programmatic: false },
    { callers: ['programmatic'], exposure: 'both', direct: false, programmatic: true }
  ])('projects exposure without widening caller permissions: $callers / $exposure', (row) => {
    const tool: ClientToolDefinition = {
      name: 'fixture_tool',
      description: 'Fixture tool.',
      inputSchema: { type: 'object' },
      allowedCallers: row.callers as NonNullable<ClientToolDefinition['allowedCallers']>,
      ...(row.exposure ? { codeModeExposure: row.exposure as 'both' } : {})
    };
    const definitions = projectCodeModeTools([codeModeToolDefinition, tool]);
    expect(definitions.some((entry) => entry.name === tool.name)).toBe(row.direct);
    const outer = definitions.find((entry) => entry.name === 'run_code')!;
    const directory = toolDirectory(outer.description);
    expect(directory).toEqual(
      row.programmatic
        ? [
            {
              name: tool.name,
              description: tool.description,
              signature: 'Record<string, unknown>'
            }
          ]
        : []
    );
    expect(projectCodeModeTools([tool]).some((entry) => entry.name === tool.name)).toBe(
      row.callers.includes('direct')
    );
  });

  it('rejects unknown exposure modes rather than granting an entry point', () => {
    const invalid = {
      ...readToolDefinition,
      codeModeExposure: 'all'
    } as unknown as ClientToolDefinition;
    expect(() => projectCodeModeTools([codeModeToolDefinition, invalid])).toThrow(
      expect.objectContaining({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' })
    );
  });

  it('projects both patch entries with the full bounded programmatic input directory', () => {
    const controls = new Set(['run_code', 'run_code_wait', 'question', 'sleep']);
    const legacyControls = new Set(['agent_start', 'agent_wait', 'agent_message', 'agent_cancel']);
    for (const tool of BUILTIN_TOOL_DEFINITIONS)
      expect(tool.allowedCallers, tool.name).toEqual(
        controls.has(tool.name) || legacyControls.has(tool.name) || tool.name === 'video_read'
          ? ['direct']
          : ['direct', 'programmatic']
      );

    const defaultsToDirect = {
      name: 'default_direct',
      description: 'Unmarked tools remain direct-only.',
      inputSchema: { type: 'object' }
    };
    const programmaticOnly = {
      name: 'programmatic_only',
      description: 'Accepts a record name.',
      inputSchema: {
        type: 'object',
        properties: { record: { type: 'string' } },
        required: ['record']
      },
      allowedCallers: ['programmatic'] as const,
      outputSchema: {
        type: 'object',
        properties: { secretOutputContract: { type: 'string' } }
      }
    };
    const widenedControls = BUILTIN_TOOL_DEFINITIONS.map((tool) =>
      controls.has(tool.name)
        ? { ...tool, allowedCallers: ['direct', 'programmatic'] as const }
        : tool
    );
    const definitions = projectCodeModeTools([
      ...widenedControls,
      defaultsToDirect,
      programmaticOnly
    ]);
    const names = definitions.map((tool) => tool.name);
    const description = definitions.find((tool) => tool.name === 'run_code')!.description;
    const directory = toolDirectory(description);
    const programmaticNames = directory.map((tool) => tool.name);

    expect(toolCallers(defaultsToDirect)).toEqual(['direct']);
    expect(allowsToolCaller(defaultsToDirect, 'programmatic')).toBe(false);
    const defaultMcp = { ...defaultsToDirect, name: 'mcp__fixture__lookup' };
    expect(toolCallers(defaultMcp)).toEqual(['direct', 'programmatic']);
    expect(allowsToolCaller(defaultMcp, 'programmatic')).toBe(true);
    expect(allowsToolCaller({ ...defaultMcp, allowedCallers: ['direct'] }, 'programmatic')).toBe(
      false
    );
    expect(
      toolCallers({ ...programmaticOnly, allowedCallers: ['programmatic', 'direct', 'direct'] })
    ).toEqual(['direct', 'programmatic']);
    expect(names).toContain('default_direct');
    expect(names).not.toContain('programmatic_only');
    expect(names).not.toContain('read');
    expect(names).not.toContain('apply_patch');
    expect(names).not.toContain('skill_load');
    expect(names).not.toContain('tool_search');
    expect(names).toEqual([
      'video_read',
      'run_code',
      'run_code_wait',
      'question',
      'sleep',
      'default_direct'
    ]);
    expect(description).toContain('\ntools.thought(');
    expect(description).not.toContain('callableNames');
    expect(description).toContain('\ntools.programmatic_only(');
    expect(description).not.toContain('"signature":');
    expect(description).not.toContain('secretOutputContract');
    expect(description).not.toContain('outputSchema');
    expect(description).not.toContain('ToolResults');
    expect(programmaticNames).toEqual(
      expect.arrayContaining([
        'programmatic_only',
        'audio_read',
        'view_video',
        'apply_patch',
        'run_command',
        'run_command_wait',
        'skill_load',
        'tool_search'
      ])
    );
    for (const name of controls) {
      expect(names).toContain(name);
      expect(programmaticNames).not.toContain(name);
      expect(
        allowsToolCaller(
          widenedControls.find((tool) => tool.name === name)!,
          'programmatic'
        )
      ).toBe(false);
    }
    expect(programmaticNames).toEqual(
      widenedControls
        .filter((tool) => allowsToolCaller(tool, 'programmatic'))
        .map((tool) => tool.name)
        .concat('programmatic_only')
        .sort()
    );
    expect(directory).toContainEqual(
      expect.objectContaining({ name: 'read', signature: expect.stringContaining('reads: Array<') })
    );
    expect(description).not.toContain('A single direct tool call is preferable');
    const withoutCodeMode = projectCodeModeTools(
      widenedControls.filter((tool) => tool.name !== 'run_code')
    );
    expect(withoutCodeMode.some((tool) => tool.name === 'run_code')).toBe(false);
    expect(withoutCodeMode.some((tool) => tool.name === 'programmatic_only')).toBe(false);
    expect(withoutCodeMode.some((tool) => tool.name === 'read')).toBe(true);
    expect(withoutCodeMode.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        'run_command',
        'run_command_wait',
        'apply_patch',
        'audio_read',
        'view_video'
      ])
    );
    expect(withoutCodeMode.some((tool) => tool.name === 'skill_load')).toBe(true);
    expect(withoutCodeMode.some((tool) => tool.name === 'tool_search')).toBe(true);
  });

  it('hides transport input modes only in programmatic tool declarations', () => {
    const raw = {
      ...applyPatchToolDefinition,
      name: 'mcp__fixture__raw',
      codeModeExposure: 'both' as const
    };
    const direct = { ...raw, name: 'direct_raw', allowedCallers: ['direct'] as const };
    const tools = [codeModeToolDefinition, raw, direct, readToolDefinition];
    const original = structuredClone(tools);
    const definitions = projectCodeModeTools(tools);
    const outer = definitions.find((tool) => tool.name === 'run_code')!;
    const directory = toolDirectory(outer.description);
    expect(outer.inputMode).toBe('json');
    expect(outer.inputSchema).toMatchObject({
      required: ['activity', 'code'],
      properties: {
        activity: {
          type: 'string',
          minLength: 1,
          description: expect.stringContaining(
            "in the user's language for the action this cell performs"
          )
        }
      }
    });
    expect(Object.keys(outer.inputSchema.properties as object)).toEqual(['activity', 'code']);
    expect(definitions.find((tool) => tool.name === direct.name)).toEqual(direct);
    expect(directoryText(outer.description)).not.toContain('inputMode');
    const visible = directory.find((tool: { name: string }) => tool.name === raw.name);
    expect(visible!.signature).toBe(
      '{input: string /* Complete patch text, including the opening and closing markers. */}'
    );
    const message = {
      role: 'tool' as const,
      name: 'tool_search',
      callId: 'search',
      content: '',
      toolSearchTools: [raw, direct, readToolDefinition]
    };
    const searched = projectCodeModeSearchResult(message, true);
    const discovered = {
      name: raw.name,
      description: expect.stringContaining(raw.description),
      inputSchema: raw.inputSchema,
      inputMode: raw.inputMode
    };
    expect(searched.toolSearchTools!.find((tool) => tool.name === raw.name)).toEqual(discovered);
    expect(
      JSON.parse(searched.content).tools.find((tool: { name: string }) => tool.name === raw.name)
    ).toEqual({ ...discovered, caller: 'both' });
    expect(searched.toolSearchTools!.find((tool) => tool.name === direct.name)).toMatchObject({
      name: direct.name,
      description: direct.description,
      inputSchema: direct.inputSchema,
      inputMode: direct.inputMode
    });
    expect(projectCodeModeSearchResult(message, false).toolSearchTools).toEqual(
      message.toolSearchTools
    );
    expect(projectCodeModeTools(tools.filter((tool) => tool.name !== 'run_code'))).toEqual(
      original.slice(1)
    );
    expect(tools).toEqual(original);
  });

  it('passes programmatic arguments unchanged regardless of the direct transport mode', async () => {
    const { home, workspace } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const input = context();
    const raw = { ...applyPatchToolDefinition, name: 'raw_text' };
    const invoke = vi.fn(async (_call: { arguments: unknown }) => ({ content: 'unchanged' }));
    input.codeMode = { tools: [raw, readToolDefinition], invoke };
    const text = String.fromCharCode(34, 96, 92, 10) + '${literal}中文😀';
    const payload = { input: text };
    try {
      const result = await host.executeTool(
        {
          name: 'run_code',
          arguments: [
            `await tools.raw_text(${JSON.stringify(payload)});`,
            `await tools.raw_text(${JSON.stringify(text)});`
          ].join(String.fromCharCode(10))
        },
        input
      );
      expectCellEnvelope(result, 'completed');
      expect(invoke.mock.calls.map(([call]) => call.arguments)).toEqual([payload, text]);
    } finally {
      await host.dispose();
    }
  });

  it('fits a populated Auto directory with each tool retaining its business schema', () => {
    const tools: ClientToolDefinition[] = Array.from({ length: 22 }, (_, index) => ({
      name: `host_tool_${index}`,
      description: 'A bounded host tool. '.repeat(48),
      allowedCallers: ['direct', 'programmatic'],
      inputSchema: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
        additionalProperties: false
      }
    }));
    const projected = projectCodeModeTools(
      [codeModeToolDefinition, ...tools].map(projectPermissionTool),
      tools.map(projectResidentPermissionTool)
    );
    const description = projected.find((tool) => tool.name === 'run_code')!.description;
    expect(description).toContain(codeModeToolDefinition.description);
    const serialized = directoryText(description);
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(32 * 1024);
    const directory = toolDirectory(description);
    expect(directory).toEqual(
      tools
        .map(({ name, description }) => ({ name, description, signature: '{value: string}' }))
        .sort((a, b) => a.name.localeCompare(b.name))
    );
  });

  it.each([-1, 0, 1])('enforces the 48 KiB directory boundary at offset %i bytes', (offset) => {
    const tool: ClientToolDefinition = {
      name: 'bounded_programmatic_tool',
      description: '',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      allowedCallers: ['programmatic']
    };
    const directoryBytes = (tools: ClientToolDefinition[]) => {
      const description = tools.find((item) => item.name === 'run_code')!.description;
      return Buffer.byteLength(directoryBlock(description));
    };
    const tools = [codeModeToolDefinition, tool];
    const targetBytes = 48 * 1024 + offset;
    const paddingBytes = targetBytes - directoryBytes(projectCodeModeTools(tools));
    tool.description = 'é'.repeat(Math.floor(paddingBytes / 2)) + 'x'.repeat(paddingBytes % 2);
    if (offset > 0) {
      expect(() => projectCodeModeTools(tools)).toThrowError(
        expect.objectContaining({ code: 'MAR_AGENT_TOOL_EXPOSURE_LIMIT' })
      );
    } else {
      expect(directoryBytes(projectCodeModeTools(tools))).toBe(targetBytes);
    }
  });

  it('returns terminal exitCode without redundant status or top-level aliases', async () => {
    const { home, workspace } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const input = context();
    input.codeMode = {
      tools: [execToolDefinition],
      invoke: (call, signal) => host.executeTool(call, { ...input, signal })
    };
    try {
      const result = await host.executeTool(
        {
          name: 'run_code',
          arguments: `
          const result = await tools.run_command({ command: 'echo ENVELOPE_OK', yieldMs: 10000 });
          observe.text({
            status: result.data.status, exitCode: result.data.exitCode,
            stdout: result.data.stdout.trim(), topLevelAlias: Object.hasOwn(result, 'exitCode')
          });
        `
        },
        input
      );
      expectCellEnvelope(result, 'completed');
      expect(JSON.parse(observedText(result))).toEqual({
        exitCode: 0,
        stdout: 'ENVELOPE_OK',
        topLevelAlias: false
      });
    } finally {
      await host.dispose();
    }
  });

  it('validates image capability, base64 and byte signatures before returning pixels', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    const png = { mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' };
    expect(TOOL_EXECUTION_LIMITS.codeMaxFrameBytes).toBeGreaterThan(
      Math.ceil(TOOL_EXECUTION_LIMITS.viewImageMaxBytes / 3) * 4 + 1024
    );
    const input = context();
    input.codeMode!.supportsImages = true;
    const observeImage = (image: unknown, ctx = input) => {
      ctx.codeMode!.invoke = async () => ({ content: 'image', images: [image as typeof png] });
      return runner.execute('observe.result(await tools.read_value({}));', ctx);
    };
    const imageOnly = await observeImage(png);
    expect(imageOnly.images).toEqual([png]);
    expect(imageOnly.observations).toMatchObject([
      { type: 'tool_result', result: { imageIndices: [0] } }
    ]);
    const published = { ...png, url: 'https://example.com/image', urlExpiresAt: Date.now() + 1000 };
    expect((await observeImage(published, input)).images).toEqual([published]);
    const { dataBase64: _bytes, ...urlOnly } = published;
    const identified = { ...png, resourceId: 'a'.repeat(64), byteSize: 8 };
    expect((await observeImage(identified, input)).images).toEqual([identified]);
    expect((await observeImage(urlOnly, input)).images).toEqual([urlOnly]);
    for (const image of [
      { ...urlOnly, url: 'file:///private/image.png' },
      { ...urlOnly, urlExpiresAt: 0 }
    ])
      await expect(observeImage(image, input)).rejects.toBeDefined();
    await expect(observeImage(png, context())).rejects.toMatchObject({
      code: 'MAR_AGENT_INPUT_CAPABILITY_UNSUPPORTED'
    });
    for (const image of [
      { ...png, mimeType: 'image/jpeg' },
      { ...png, dataBase64: 'bm90LWFuLWltYWdl' },
      { ...png, dataBase64: '===' },
      { ...png, extra: 'must-not-leak' }
    ])
      await expect(observeImage(image, input)).rejects.toBeDefined();
    await runner.dispose();
  });

  it.each(['result', 'text'])(
    'observes seven images through %s without a fixed image-count cap',
    async (method) => {
      const { workspace } = await fixture();
      const png = { mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' };
      const runner = new CodeModeTool(
        new WorkspacePathResolver(workspace),
        {},
        directLocalProcessExecutor,
        signalProcessTree
      );
      const input = context();
      input.codeMode!.supportsImages = true;
      input.codeMode!.invoke = async () => ({
        content: 'Seven images.',
        images: Array(7).fill(png)
      });
      try {
        const result = await runner.execute(
          `observe.${method}(await tools.read_value({}));`,
          input
        );
        expect(JSON.parse(result.content)).toHaveLength(1);
        expect(result.images).toEqual(Array(7).fill(png));
        expect(
          result.observations?.flatMap((observation) =>
            observation.type === 'tool_result'
              ? (observation.result.imageIndices ?? [])
              : (observation.imageIndices ?? [])
          )
        ).toEqual([0, 1, 2, 3, 4, 5, 6]);
        expect(result.observations?.map((observation) => observation.type)).toEqual([
          'tool_result'
        ]);
      } finally {
        await runner.dispose();
      }
    }
  );

  it('omits structured image payloads from text without changing explicit image output', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    const png = { mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' };
    const input = context();
    input.codeMode!.supportsImages = true;
    input.codeMode!.invoke = async () => ({ content: 'image', images: [png] });
    try {
      const result = await runner.execute(
        `
        const image = ${JSON.stringify(png)};
        const envelope = { content: 'Viewed image.', data: { bytes: 8 }, images: [image] };
        observe.text(envelope);
        observe.text(image);
        observe.text([image]);
        observe.result(await tools.read_value({}));
        observe.text({ unchanged: image.dataBase64 === ${JSON.stringify(png.dataBase64)} });
      `,
        input
      );
      expect(result.content).not.toContain(png.dataBase64);
      const lines = observedValues(result);
      const summary = {
        mimeType: 'image/png',
        dataBase64: '[image payload omitted]'
      };
      expect(JSON.parse(lines[0]!)).toEqual({
        content: 'Viewed image.',
        data: { bytes: 8 },
        images: [summary]
      });
      expect(JSON.parse(lines[1]!)).toEqual(summary);
      expect(JSON.parse(lines[2]!)).toEqual([summary]);
      expect(JSON.parse(lines[3]!)).toEqual({ unchanged: true });
      expect(result.images).toEqual([png]);
      expect(result.truncated).toBe(false);
    } finally {
      await runner.dispose();
    }
  });

  it('summarizes large image payloads before text budgeting without guessing at ordinary data', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    try {
      const result = await runner.execute(
        `
        const image = { mimeType: 'image/png', dataBase64: 'A'.repeat(1100000) };
        observe.text({ nested: { images: [image] } });
        observe.text({ mimeType: 'application/octet-stream', dataBase64: 'ordinary' });
        observe.text({ dataBase64: 'no-image-type' });
        observe.text({ mimeType: 'image/png', dataBase64: 123 });
        observe.text('explicit string remains unchanged');
      `,
        context()
      );
      const text = observedText(result);
      expect(text).toContain('[image payload omitted]');
      expect(text).toContain('ordinary');
      expect(text).toContain('no-image-type');
      expect(text).toContain('"dataBase64":123');
      expect(text).toContain('explicit string remains unchanged');
      expect(text).not.toContain('truncated output');
      expect(result.images).toBeUndefined();
      expect(result.truncated).toBe(false);
    } finally {
      await runner.dispose();
    }
  });

  it('summarizes native MCP image objects but leaves strings and ordinary data unchanged', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    try {
      const result = await runner.execute(
        `
        const image = { type: 'image', mimeType: 'image/png', data: 'MCP_PIXELS' };
        observe.text({ nested: [image] });
        observe.text({ unchanged: image.data === 'MCP_PIXELS' });
        observe.text(JSON.stringify(image));
        observe.text(image.data);
        observe.text({ mimeType: 'image/png', data: 'ordinary' });
        observe.text({ type: 'image', mimeType: 'application/octet-stream', data: 'binary' });
        observe.text({ type: 'image', mimeType: 'image/png', data: 123 });
        observe.text({ type: 'image', mimeType: 'image/png', data: 'A'.repeat(1100000) });
      `,
        context()
      );
      const lines = observedValues(result);
      expect(JSON.parse(lines[0]!)).toEqual({
        nested: [
          {
            type: 'image',
            mimeType: 'image/png',
            data: '[image payload omitted]'
          }
        ]
      });
      expect(JSON.parse(lines[1]!)).toEqual({ unchanged: true });
      expect(lines[2]).toBe('{"type":"image","mimeType":"image/png","data":"MCP_PIXELS"}');
      expect(lines[3]).toBe('MCP_PIXELS');
      expect(JSON.parse(lines[4]!)).toEqual({ mimeType: 'image/png', data: 'ordinary' });
      expect(JSON.parse(lines[5]!)).toEqual({
        type: 'image',
        mimeType: 'application/octet-stream',
        data: 'binary'
      });
      expect(JSON.parse(lines[6]!)).toEqual({ type: 'image', mimeType: 'image/png', data: 123 });
      expect(JSON.parse(lines[7]!).data).toBe('[image payload omitted]');
      expect(result.images).toBeUndefined();
      expect(result.truncated).toBe(false);
    } finally {
      await runner.dispose();
    }
  });

  it('runs QuickJS in a managed worker owned by the Session', async () => {
    const { home, workspace } = await fixture();
    const pids: number[] = [];
    const host = new LocalAgentHost({
      homeDirectory: home,
      workspace,
      processExecutor: {
        spawn: async (request) => {
          expect(request.shell).toBe(false);
          expect(request.owner).toEqual({ sessionId: 'session' });
          const child = await directLocalProcessExecutor.spawn(request);
          pids.push(child.pid!);
          return child;
        }
      }
    });
    try {
      const result = await host.executeTool(
        { name: 'run_code', arguments: 'observe.text(typeof process)' },
        context()
      );
      expect(observedText(result)).toBe('undefined');
      expect(result.data).toMatchObject({ toolCalls: 0, status: 'completed' });
      expect(pids).toHaveLength(1);
      expect(() => process.kill(pids[0]!, 0)).not.toThrow();
      await host.disposeSessionResources('session');
      expect(() => process.kill(pids[0]!, 0)).toThrow();
    } finally {
      await host.dispose();
    }
  });

  it('does not start a worker if preparing its tool snapshot fails', async () => {
    const { home, workspace } = await fixture();
    const spawn = vi.fn(async () => {
      throw new Error('The worker should not have been started.');
    });
    const host = new LocalAgentHost({ homeDirectory: home, workspace, processExecutor: { spawn } });
    const input = context();
    input.codeMode!.tools = [
      {
        ...input.codeMode!.tools[0]!,
        get inputSchema() {
          throw new AgentError('TEST_SCHEMA_FAILED', 'The tool schema could not be read.');
        }
      }
    ];
    try {
      await expect(
        host.executeTool({ name: 'run_code', arguments: 'observe.text(1)' }, input)
      ).rejects.toMatchObject({ code: 'TEST_SCHEMA_FAILED' });
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
  });

  it('does not fall back when the QuickJS worker cannot initialize WASM', async () => {
    const { home, workspace } = await fixture();
    const host = new LocalAgentHost({
      homeDirectory: home,
      workspace,
      processExecutor: {
        spawn: (request) =>
          directLocalProcessExecutor.spawn({
            ...request,
            args: [
              '--import',
              'data:text/javascript,delete%20globalThis.WebAssembly',
              ...request.args!
            ]
          })
      }
    });
    const input = context();
    const invoke = vi.fn(input.codeMode!.invoke);
    input.codeMode!.invoke = invoke;
    try {
      await expect(
        host.executeTool(
          { name: 'run_code', arguments: 'await tools.read_value({value: 1});' },
          input
        )
      ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_ENGINE_FAILED' });
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
  });

  it('runs safe calls concurrently and allows JavaScript to catch one tool failure', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    const pending: Array<() => void> = [];
    const input = context();
    input.codeMode!.invoke = async (call) => {
      const value = (call.arguments as { value: number }).value;
      if (value === 0) throw new AgentError('TEST_TOOL_FAILED', 'Expected failure');
      await new Promise<void>((resolve) => {
        pending.push(resolve);
        if (pending.length === 2) pending.forEach((done) => done());
      });
      return { content: String(value) };
    };
    const output = await runner.execute(
      `
      const values = await Promise.all([1, 2].map(value => tools.read_value({ value })));
      observe.text(values.map(value => value.content));
      try { await tools.read_value({ value: 0 }); } catch (error) { observe.text(error.code); }
    `,
      input
    );
    expect(observedText(output)).toBe('["1","2"]\nTEST_TOOL_FAILED');
  });

  it('rejects unknown tools, recursion and invalid input without falling back', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    await expect(
      runner.execute({ code: 'observe.text(1)', extra: true }, context())
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID'
    });
    for (const name of ['unknown', 'run_code'])
      await expect(runner.execute(`await tools.${name}({})`, context())).rejects.toMatchObject({
        code: 'MAR_AGENT_TOOL_NOT_AVAILABLE'
      });
    const withoutAdmission = { ...context(), codeMode: undefined };
    await expect(runner.execute('observe.text("blocked")', withoutAdmission)).rejects.toMatchObject(
      {
        code: 'MAR_AGENT_TOOL_NOT_AVAILABLE'
      }
    );
  });

  it('calls direct-listed tools by name without permitting recursive cells or unknown tools', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    const invoked: string[] = [];
    const input = context();
    input.codeMode = {
      tools: [
        {
          name: 'direct_only',
          description: 'Direct callers only.',
          allowedCallers: ['direct'],
          inputSchema: { type: 'object' }
        },
        ...['run_code', 'run_code_wait', 'question', 'sleep'].map((name) => ({
          name,
          description: 'Control tools remain direct-only.',
          allowedCallers: ['direct', 'programmatic'] as const,
          inputSchema: { type: 'object' }
        }))
      ],
      invoke: async (call) => {
        invoked.push(call.name);
        return { content: 'unexpected invocation' };
      }
    };
    try {
      for (const name of ['direct_only', 'question', 'sleep', 'run_code_wait'])
        await runner.execute(`await tools.${name}({})`, input);
      for (const name of ['run_code', 'unregistered'])
        await expect(runner.execute(`await tools.${name}({})`, input)).rejects.toMatchObject({
          code: 'MAR_AGENT_TOOL_NOT_AVAILABLE'
        });
      expect(invoked).toEqual(['direct_only', 'question', 'sleep', 'run_code_wait']);
    } finally {
      await runner.dispose();
    }
  });

  it.each([
    { syntax: 'await import("node:fs")', code: 'MAR_AGENT_CODE_IMPORT_DENIED' },
    { syntax: 'import * as fs from "node:fs";', code: 'MAR_AGENT_CODE_SYNTAX_ERROR' }
  ])('rejects dynamic and static module import: $syntax', async ({ syntax, code }) => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    try {
      await expect(runner.execute(syntax, context())).rejects.toMatchObject({ code });
    } finally {
      await runner.dispose();
    }
  });

  it('retains source-relative syntax diagnostics without executing or exposing the worker stack', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      undefined,
      directLocalProcessExecutor,
      signalProcessTree
    );
    const input = context();
    let invoked = 0;
    input.codeMode!.invoke = async () => {
      invoked++;
      return { content: 'must not execute' };
    };
    try {
      const failure = await runner
        .start(
          'observe.text("must not observe");\nawait tools.read_value({});\nconst broken = {offset: 1, 230};',
          input
        )
        .catch((error) => error);
      const message = failure.publicMessage;
      expect(failure).toMatchObject({ code: 'MAR_AGENT_CODE_SYNTAX_ERROR' });
      expect(message).not.toContain('MAR_AGENT_CODE_SYNTAX_ERROR:');
      expect(message).not.toContain('code-mode.js');
      expect(message).toContain('No tools were executed.');
      expect(message).toContain('Line 3, column 31.');
      expect(message).toContain('^');
      expect(message).toContain('3 | const broken = {offset: 1, 230};');
      expect(message).not.toContain('at code-mode');
      expect(invoked).toBe(0);
      expect(failure.result.observations).toEqual([]);
      expect(failure.result.calls).toEqual([]);
      expect(failure.result.data).toMatchObject({ status: 'failed' });
      const replay = await runner.wait({ cellId: failure.result.data.cellId }, input);
      expect(replay.data).toMatchObject({
        status: 'failed',
        error: { code: 'MAR_AGENT_CODE_SYNTAX_ERROR', message }
      });
    } finally {
      await runner.dispose();
    }
  });

  it.each([
    {
      error: new AgentError('TEST_TOOL_FAILED', 'Expected tool failure.'),
      message: 'Expected tool failure.'
    },
    {
      error: Object.assign(new Error('Expected tool failure.'), { code: 'TEST_TOOL_FAILED' }),
      message: 'Expected tool failure.'
    },
    {
      error: new AgentError('TEST_TOOL_FAILED', 'Expected tool failure.', {
        cause: Object.assign(new Error('Underlying access denied.'), { code: 'EACCES' })
      }),
      message: 'Expected tool failure. Caused by: EACCES: Underlying access denied.'
    }
  ])('does not duplicate the nested tool error prefix: $message', async ({ error, message }) => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      undefined,
      directLocalProcessExecutor,
      signalProcessTree
    );
    const input = context();
    input.codeMode!.invoke = async () => {
      throw error;
    };
    try {
      const failure = await runner
        .start('observe.text("earlier evidence"); await tools.read_value({});', input)
        .catch((error) => error);
      expect(failure).toMatchObject({ code: 'TEST_TOOL_FAILED', publicMessage: message });
      expect(failure.message).toBe(`TEST_TOOL_FAILED: ${message}`);
      expect(observedText(failure.result)).toBe('earlier evidence');
      expect(failure.result.data).toMatchObject({
        status: 'failed',
        error: { code: 'TEST_TOOL_FAILED', message }
      });
      const replay = await runner.wait({ cellId: failure.result.data.cellId }, input);
      expect(replay.data).toMatchObject({
        status: 'failed',
        error: { code: 'TEST_TOOL_FAILED', message }
      });
      const caught = await runner.execute(
        'try { await tools.read_value({}); } catch (error) { observe.result(error); }',
        input
      );
      expect(caught.observations?.[0]).toMatchObject({
        type: 'tool_result',
        outcome: 'failed',
        result: { content: JSON.stringify({ error: 'TEST_TOOL_FAILED', message }) }
      });
    } finally {
      await runner.dispose();
    }
  });

  it('preserves guest exception codes and starts a clean engine for the next cell', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    try {
      await expect(
        runner.execute(
          `throw Object.assign(new Error("Expected guest failure."), { code: "TEST_GUEST_FAILURE" });`,
          context()
        )
      ).rejects.toMatchObject({ code: 'TEST_GUEST_FAILURE' });
      const clean = await runner.execute('observe.text("CLEAN_CELL_OK")', context());
      expect(observedText(clean)).toBe('CLEAN_CELL_OK');
      expect(clean.data).toMatchObject({ toolCalls: 0 });
    } finally {
      await runner.dispose();
    }
  });

  it('honors the whole-cell Host policy hook and does not bypass executor failure', async () => {
    const { home, workspace } = await fixture();
    let spawned = 0;
    let blocked = true;
    const host = new LocalAgentHost({
      homeDirectory: home,
      workspace,
      beforeToolExecute: async () => {
        if (blocked) throw new AgentError('TEST_POLICY_DENIED', 'Host policy denied this cell');
      },
      processExecutor: {
        spawn: async () => {
          spawned++;
          throw new AgentError('TEST_EXECUTOR_DENIED', 'Host executor denied this cell');
        }
      }
    });
    try {
      expect((await host.describe()).capabilities).toContain('code.execute');
      await expect(
        host.executeTool(
          { name: 'run_code', arguments: 'observe.text(1)' },
          {
            ...context()
          }
        )
      ).rejects.toMatchObject({ code: 'TEST_POLICY_DENIED' });
      expect(spawned).toBe(0);
      blocked = false;
      await expect(
        host.executeTool({ name: 'run_code', arguments: 'observe.text(1)' }, context())
      ).rejects.toMatchObject({ code: 'TEST_EXECUTOR_DENIED' });
      expect(spawned).toBe(1);
    } finally {
      await host.dispose();
    }
  });

  it('aborts pending tools and the cell but truncates excessive ordinary output', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    const abort = new AbortController();
    const input = context(abort.signal);
    let observedAbort = false;
    input.codeMode!.invoke = async (_call, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            observedAbort = true;
            reject(signal.reason);
          },
          { once: true }
        );
        abort.abort(new Error('Stop cell'));
      });
    await expect(runner.execute('await tools.read_value({ value: 1 })', input)).rejects.toThrow(
      'Stop cell'
    );
    expect(observedAbort).toBe(true);
    const result = await runner.execute('observe.text("x".repeat(2_000_000))', context());
    expect(result.truncated).toBe(true);
    expect(result.observations).toMatchObject([{ type: 'value', truncated: true }]);
    expect(observedValues(result)[0]).toHaveLength(TOOL_EXECUTION_LIMITS.codeMaxOutputBytes);
    expect(result.data).toMatchObject({
      outputBytes: 2_000_000,
      outputDroppedBytes: 2_000_000 - TOOL_EXECUTION_LIMITS.codeMaxOutputBytes
    });
  });

  it('terminates a busy JavaScript loop without blocking the Agent event loop', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    const abort = new AbortController();
    const input = context(abort.signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    input.codeMode!.invoke = async () => {
      timer = setTimeout(() => abort.abort(new Error('Stop busy loop')), 50);
      return { content: 'ready' };
    };
    try {
      await expect(
        runner.execute('await tools.read_value({}); while (true) {}', input)
      ).rejects.toThrow('Stop busy loop');
    } finally {
      if (timer) clearTimeout(timer);
      await runner.dispose();
    }
  });

  it('does not report completion when tool promises were left unawaited', async () => {
    const { workspace } = await fixture();
    const runner = new CodeModeTool(
      new WorkspacePathResolver(workspace),
      {},
      directLocalProcessExecutor,
      signalProcessTree
    );
    const input = context();
    input.codeMode!.invoke = async (_call, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        if (signal.aborted) reject(signal.reason);
      });
    await expect(
      runner.execute('tools.read_value({ value: 1 }); observe.text("done");', input)
    ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_INCOMPLETE' });
    await runner.dispose();
  });
});
