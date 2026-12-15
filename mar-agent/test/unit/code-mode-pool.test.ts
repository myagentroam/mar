import {
  applyCodeModeStateMutations,
  type CodeModeStateEntry,
  type CodeModeStateMutation
} from '../../src/session/code-state.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { it, expect, vi } from 'vitest';
import { LocalAgentHost, type ToolExecutionContext } from '../../src/host.js';
import { CodeModeTool } from '../../src/tools/code-mode/index.js';
import { WorkspacePathResolver } from '../../src/tools/shared/path-resolver.js';
import {
  directLocalProcessExecutor,
  signalProcessTree
} from '../../src/host/local-process-executor.js';

async function fixture() {
  const workspace = await mkdtemp(join(tmpdir(), 'mar-pool-'));
  const host = new LocalAgentHost({ homeDirectory: workspace, workspace });
  const spawn = vi.spyOn(directLocalProcessExecutor, 'spawn');
  const child = (i = 0) => spawn.mock.results[i]!.value;
  const run = async (code: string, options: Partial<ToolExecutionContext> = {}) => {
    const result = await host.executeTool(
      { name: 'code_exec', arguments: code },
      {
        mode: 'run',
        sessionId: 'session',
        executionId: 'execution',
        signal: new AbortController().signal,
        codeMode: { tools: [], invoke: async () => ({ content: '' }) },
        ...options
      }
    );
    return result.observations?.map((o) => (o.type === 'value' ? o.value : o.result.content));
  };
  return {
    host,
    spawn,
    child,
    run,
    async cleanup() {
      spawn.mockRestore();
      await host.dispose();
      await rm(workspace, { recursive: true, force: true });
    }
  };
}

it('lets a second cell inspect live state, reuse functions with its own tools and repair a failed cell', async () => {
  const { run, cleanup, spawn } = await fixture();
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const options = (label: string) => ({
    codeMode: {
      tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object' } }],
      invoke: async () => {
        if (label === 'A') {
          ready.resolve();
          await resume.promise;
        }
        return { content: label };
      }
    }
  });
  try {
    const a = run(
      `
      state.debug = {rows:[{n:1}], read:async()=> (await tools.echo({})).content};
      const row = state.debug.rows[0];
      await tools.echo({});
      if(row.n !== 2) throw Error('Stale alias');
      state.debug.rows.push({n:3}); throw Error('Debug stop');
    `,
      options('A')
    );
    await Promise.race([ready.promise, a]);
    expect(
      await run(`state.debug.rows[0].n++; observe.text(await state.debug.read());`, options('B'))
    ).toEqual(['B']);
    expect(spawn).toHaveBeenCalledTimes(1);
    resume.resolve();
    await expect(a).rejects.toThrow('Debug stop');
    expect(await run('observe.text(state.debug.rows);')).toEqual(['[{"n":2},{"n":3}]']);
  } finally {
    resume.resolve();
    await cleanup();
  }
});

it('interrupts a busy sibling without cancelling another cell or losing its checkpoint', async () => {
  const { run, host, cleanup, spawn } = await fixture();
  const ctx: ToolExecutionContext = {
    sessionId: 'session',
    executionId: 'another',
    mode: 'run',
    signal: new AbortController().signal,
    codeMode: { tools: [], invoke: async () => ({ content: '' }) }
  };
  const start = async (code: string) => {
    const result = await host.executeTool({ name: 'code_exec', arguments: code }, ctx);
    return (result.data as { cellId: string }).cellId;
  };
  const wait = (cellId: string, action: 'poll' | 'cancel') =>
    host.executeTool({ name: 'code_exec_wait', arguments: { cellId, action } }, ctx);
  try {
    const a = await start(
      'state.trace=[]; cell.yield_control(); while(!state.resume) await cell.sleep(20); state.trace.push(2);'
    );
    const b = await start('state.trace.push(1);state.busy=true;cell.yield_control();while(true){}');
    expect((await wait(b, 'cancel')).data).toMatchObject({ status: 'cancelled' });
    await run('state.resume=true');
    expect((await wait(a, 'poll')).data).toMatchObject({ status: 'completed' });
    expect(await run('observe.text([state.busy,state.trace]);')).toEqual(['[true,[1,2]]']);
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    await cleanup();
  }
});

it('serializes overlapping checkpoints and recovers nested functions after a worker crash', async () => {
  const { run, child, spawn, cleanup } = await fixture();
  let stored: readonly CodeModeStateEntry[] = [];
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const options = () => ({
    codeMode: {
      state: stored,
      tools: [{ name: 'pause', description: 'fixture', inputSchema: { type: 'object' } }],
      async invoke() {
        ready.resolve();
        await release.promise;
        return { content: '' };
      },
      async commitState(
        changes: readonly CodeModeStateMutation[],
        _touches?: readonly string[],
        expected?: readonly CodeModeStateEntry[]
      ) {
        expect(expected).toEqual(stored);
        stored = applyCodeModeStateMutations(stored, changes);
        return stored;
      }
    }
  });
  try {
    const a = run('state.stats={n:0};await tools.pause({});state.stats.n++;', options());
    await Promise.race([ready.promise, a]);
    await run('state.stats.n++;state.stats.add=x=>x+state.stats.n;', options());
    release.resolve();
    await a;
    expect(spawn).toHaveBeenCalledTimes(1);
    const proc = await child();
    const closed = once(proc, 'close');
    proc.kill('SIGKILL');
    await closed;
    expect(await run('observe.text(state.stats.add(3));', options())).toEqual(['5']);
    stored = [];
    expect(await run('observe.text(Object.keys(state));', options())).toEqual(['[]']);
  } finally {
    release.resolve();
    await cleanup();
  }
});

it('pools a process but not globals, prototypes, tools, pending jobs or observations', async () => {
  const { host, spawn, child, run, cleanup } = await fixture();
  try {
    const result = await run(
      `globalThis.privateCell=42;Object.prototype.secret=1;
  const spin=()=>Promise.resolve().then(spin);spin();
  observe.result(await tools.echo({}));`,
      {
        codeMode: {
          tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object' } }],
          invoke: async () => ({ content: 'first' })
        }
      }
    );
    expect(result).toEqual(['first']);
    const worker = await child();
    for (let i = 0; i < 14; i++)
      expect(
        await run(`observe.text([typeof privateCell,({}).secret,Object.keys(tools).length])`)
      ).toEqual(['["undefined",null,0]']);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(worker.exitCode).toBeNull();
    await host.disposeSessionResources('session');
    expect(worker.signalCode ?? worker.exitCode).not.toBeNull();
  } finally {
    await cleanup();
  }
});
it('isolates Sessions, evicts dead workers, preserves ordinary failures and closes idle processes', async () => {
  const { host, spawn, child, run, cleanup } = await fixture();
  try {
    await run('1');
    const first = await child();
    const bytes = first.stdin.bytesWritten;
    await run('2', { sessionId: 'other' });
    expect(first.stdin.bytesWritten).toBe(bytes);
    const closed = once(first, 'close');
    first.kill('SIGKILL');
    await closed;
    await expect(run('throw Error("failure")')).rejects.toMatchObject({
      code: 'MAR_AGENT_CODE_FAILED'
    });
    expect(await run('observe.text(1)')).toEqual(['1']);
    expect(spawn).toHaveBeenCalledTimes(3);
    const replacement = await child(2);
    await host.dispose();
    expect(replacement.signalCode ?? replacement.exitCode).not.toBeNull();
  } finally {
    await cleanup();
  }
});
it('shares one runtime across concurrent calls and keeps at most two idle workers across Sessions', async () => {
  const { spawn, run, child, cleanup } = await fixture();
  try {
    await Promise.all([1, 2, 3].map((n) => run(`await cell.sleep(80);observe.text(${n})`)));
    expect(spawn).toHaveBeenCalledTimes(1);
    await Promise.all(
      ['two', 'three'].map((sessionId) => run('await cell.sleep(80)', { sessionId }))
    );
    expect(spawn).toHaveBeenCalledTimes(3);
    const children = await Promise.all([child(), child(1), child(2)]);
    await vi.waitFor(() =>
      expect(children.filter((c) => c.signalCode === null && c.exitCode === null)).toHaveLength(2)
    );
    await run('1', { sessionId: 'two' });
    expect(spawn).toHaveBeenCalledTimes(3);
  } finally {
    await cleanup();
  }
});

it('reloads external changes after a read-only checkpoint returns a different snapshot', async () => {
  const { run, spawn, cleanup } = await fixture();
  const replacement = [{ key: 'n', value: 2 }];
  const codeMode = {
    state: [{ key: 'n', value: 1 }],
    tools: [],
    invoke: async () => ({ content: '' }),
    commitState: async () => replacement
  };
  try {
    expect(await run('observe.text(state.n)', { codeMode })).toEqual(['1']);
    codeMode.state = replacement;
    expect(await run('observe.text(state.n)', { codeMode })).toEqual(['2']);
    expect(await run('observe.text(state.n)', { codeMode })).toEqual(['2']);
    expect(spawn).toHaveBeenCalledTimes(2);
  } finally {
    await cleanup();
  }
});

it('does not advance the baseline of an overlapping writer after a stale read', async () => {
  const { run, cleanup } = await fixture();
  const original = [{ key: 'n', value: 1 }];
  const replacement = [{ key: 'n', value: 2 }];
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let writerBaseline: readonly CodeModeStateEntry[] | undefined;
  const codeMode = {
    state: original,
    tools: [{ name: 'pause', description: 'fixture', inputSchema: { type: 'object' } }],
    async invoke() {
      ready.resolve();
      await resume.promise;
      return { content: '' };
    },
    async commitState(
      changes: readonly CodeModeStateMutation[],
      _touches?: readonly string[],
      expected?: readonly CodeModeStateEntry[]
    ) {
      if (changes.length) {
        writerBaseline = expected;
        throw new Error('state conflict');
      }
      return replacement;
    }
  };
  try {
    const writer = run('await tools.pause({}); state.n=3;', { codeMode });
    await Promise.race([ready.promise, writer]);
    expect(await run('observe.text(state.n)', { codeMode })).toEqual(['1']);
    resume.resolve();
    await expect(writer).rejects.toThrow();
    expect(writerBaseline).toEqual(original);
  } finally {
    resume.resolve();
    await cleanup();
  }
});

it('discards a worker if the host cannot commit its state', async () => {
  const { run, child, spawn, cleanup } = await fixture();
  try {
    await run('1');
    const failure = Object.assign(new Error('commit failed'), { code: 'TEST_COMMIT' });
    await expect(
      run('state.set("x",1)', {
        codeMode: {
          tools: [],
          invoke: async () => ({ content: '' }),
          commitState: async () => {
            throw failure;
          }
        }
      })
    ).rejects.toThrow();
    const failed = await child();
    expect(failed.signalCode ?? failed.exitCode).not.toBeNull();
    await run('2');
    expect(spawn).toHaveBeenCalledTimes(2);
  } finally {
    await cleanup();
  }
});

it('reuses the same Session runtime without capturing environment overlays', async () => {
  const { host, spawn, run, child, cleanup } = await fixture();
  try {
    await run('state.n = 1');
    const first = await child();
    await host.extensionPorts.environment!.set(
      { key: 'POOL_TEST', value: 'active' },
      {
        operationId: 'operation',
        sessionEpoch: 1,
        actor: 'sdk',
        entry: 'native-api',
        sessionId: 'session',
        executionId: 'execution',
        signal: new AbortController().signal
      }
    );
    expect(await run('observe.text(++state.n)', { executionId: 'new' })).toEqual(['2']);
    expect(first.exitCode).toBeNull();
    expect(spawn).toHaveBeenCalledTimes(1);
    await host.disposeSessionResources('session');
    await run('1');
    expect(spawn.mock.calls[1]![0].environment).not.toHaveProperty('POOL_TEST');
  } finally {
    await cleanup();
  }
});

it.each([false, true])(
  'cancels an unfinished executor start when the Session closes (during spawn: %s)',
  async (duringSpawn) => {
    let disposed: Promise<void> | undefined;
    const home = await mkdtemp(join(tmpdir(), 'mar-start-'));
    const ready = Promise.withResolvers<AbortSignal | undefined>();
    const release = Promise.withResolvers<void>();
    const host = new LocalAgentHost({
      homeDirectory: home,
      workspace: home,
      processExecutor: {
        async spawn(request) {
          ready.resolve(request.signal);
          request.signal?.addEventListener('abort', () => release.resolve(), { once: true });
          if (duringSpawn) disposed = host.disposeSessionResources('closing');
          await release.promise;
          request.signal?.throwIfAborted();
          throw Error('executor was not cancelled');
        }
      }
    });
    const pending = host
      .executeTool(
        { name: 'code_exec', arguments: '1' },
        {
          sessionId: 'closing',
          executionId: 'exec',
          mode: 'run',
          signal: new AbortController().signal,
          codeMode: { tools: [], invoke: async () => ({ content: '' }) }
        }
      )
      .catch((error: unknown) => error);
    try {
      const signal = await ready.promise;
      disposed ??= host.disposeSessionResources('closing');
      expect(signal?.aborted).toBe(true);
      await disposed;
      expect((await host.listSessionResources('closing')).codeCells).toEqual([]);
    } finally {
      release.resolve();
      await pending;
      await host.dispose();
      await rm(home, { recursive: true, force: true });
    }
  }
);

it('restores the session for the first dispatched cell when its predecessor is cancelled during spawn', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-spawn-'));
  let starts = 0;
  const spawning = Promise.withResolvers<void>();
  const joined = Promise.withResolvers<void>();
  const tool = new CodeModeTool(
    new WorkspacePathResolver(home),
    undefined,
    {
      async spawn(request) {
        starts++;
        spawning.resolve();
        await joined.promise;
        request.signal?.throwIfAborted();
        return directLocalProcessExecutor.spawn(request);
      }
    },
    signalProcessTree
  );
  const controller = new AbortController();
  const state = [{ key: 'saved', value: 42 }];
  const ctx: ToolExecutionContext = {
    mode: 'run',
    sessionId: 'one',
    executionId: 'one',
    signal: controller.signal,
    codeMode: { tools: [], state, invoke: async () => ({ content: '' }) }
  };
  try {
    const first = expect(tool.execute('state.saved = 0', ctx)).rejects.toThrow('cancelled');
    await spawning.promise;
    const second = tool.execute('observe.text(state.saved)', {
      ...ctx,
      signal: new AbortController().signal,
      codeMode: {
        ...ctx.codeMode!,
        get state() {
          // Let the second caller join before cancelling the original waiter.
          queueMicrotask(() => {
            controller.abort(new Error('cancelled'));
            joined.resolve();
          });
          return state;
        }
      }
    });
    const [, result] = await Promise.all([first, second]);
    expect(starts).toBe(1);
    expect(result.observations).toMatchObject([{ value: '42' }]);
  } finally {
    joined.resolve();
    await tool.dispose();
    await rm(home, { recursive: true, force: true });
  }
});

it('cancels one context without poisoning the next lease', async () => {
  const { host, run, child, spawn, cleanup } = await fixture();
  try {
    await run('1');
    const worker = await child();
    const ctx: ToolExecutionContext = {
      mode: 'run',
      signal: new AbortController().signal,
      sessionId: 'session',
      executionId: 'execution',
      codeMode: { tools: [], invoke: async () => ({ content: '' }) }
    };
    const started = await host.executeTool(
      {
        name: 'code_exec',
        arguments: 'state.beforeCancel = 42; await cell.yield_control();await cell.sleep(30000);'
      },
      ctx
    );
    const { cellId } = started.data as { cellId: string };
    const stopped = await host.executeTool(
      { name: 'code_exec_wait', arguments: { action: 'cancel', cellId } },
      ctx
    );
    expect(stopped.data).toMatchObject({ status: 'cancelled' });
    expect(worker.signalCode ?? worker.exitCode).toBeNull();
    expect(await run('observe.text(state.beforeCancel)')).toEqual(['42']);
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    await cleanup();
  }
});

it('admits a new Session when earlier owners filled the idle pool', async () => {
  const { run, child, spawn, cleanup } = await fixture();
  try {
    for (const sessionId of ['first', 'second', 'third', 'third']) await run('1', { sessionId });
    expect(spawn).toHaveBeenCalledTimes(3);
    const oldest = await child();
    await vi.waitFor(() => expect(oldest.signalCode ?? oldest.exitCode).not.toBeNull());
  } finally {
    await cleanup();
  }
});

it('reads the Host snapshot only once before acquiring the worker', async () => {
  const { run, cleanup } = await fixture();
  const snapshot = vi.fn(() => [{ key: 'n', value: 1 }]);
  try {
    expect(
      await run('observe.text(state.n)', {
        codeMode: {
          tools: [],
          invoke: async () => ({ content: '' }),
          get state() {
            return snapshot();
          }
        }
      })
    ).toEqual(['1']);
    expect(snapshot).toHaveBeenCalledOnce();
  } finally {
    await cleanup();
  }
});

it('keeps the previous worker idle when collecting the next state snapshot fails', async () => {
  const { run, spawn, child, cleanup } = await fixture();
  try {
    await run('1');
    const existing = await child();
    const bytes = existing.stdin.bytesWritten;
    await expect(
      run('2', {
        codeMode: {
          tools: [],
          invoke: async () => ({ content: '' }),
          get state(): never {
            throw new Error('snapshot unavailable');
          }
        }
      })
    ).rejects.toThrow();
    expect(existing.stdin.bytesWritten).toBe(bytes);
    await run('3');
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    await cleanup();
  }
});
