import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { it, expect, vi } from 'vitest';
import { LocalAgentHost, type ToolExecutionContext } from '../../src/host.js';
import { directLocalProcessExecutor } from '../../src/host/local-process-executor.js';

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
it('isolates executions, evicts dead and failed workers and closes idle processes', async () => {
  const { host, spawn, child, run, cleanup } = await fixture();
  try {
    await run('1');
    const first = await child();
    const bytes = first.stdin.bytesWritten;
    await run('2', { executionId: 'other' });
    expect(first.stdin.bytesWritten).toBe(bytes);
    const closed = once(first, 'close');
    first.kill('SIGKILL');
    await closed;
    await expect(run('throw Error("failure")')).rejects.toMatchObject({
      code: 'MAR_AGENT_CODE_FAILED'
    });
    expect(await run('observe.text(1)')).toEqual(['1']);
    expect(spawn).toHaveBeenCalledTimes(4);
    const replacement = await child(3);
    await host.dispose();
    expect(replacement.signalCode ?? replacement.exitCode).not.toBeNull();
  } finally {
    await cleanup();
  }
});
it('grows on concurrent calls and keeps at most two idle workers', async () => {
  const { spawn, run, child, cleanup } = await fixture();
  try {
    await Promise.all([1, 2, 3].map((n) => run(`await cell.sleep(80);observe.text(${n})`)));
    expect(spawn).toHaveBeenCalledTimes(3);
    const children = await Promise.all([child(), child(1), child(2)]);
    await vi.waitFor(() =>
      expect(children.filter((c) => c.signalCode === null && c.exitCode === null)).toHaveLength(2)
    );
    await run('1');
    expect(spawn).toHaveBeenCalledTimes(3);
  } finally {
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

it('does not lease a process across an environment change', async () => {
  const { host, spawn, run, child, cleanup } = await fixture();
  try {
    await run('1');
    const first = await child();
    const bytes = first.stdin.bytesWritten;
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
    await run('2');
    expect(first.stdin.bytesWritten).toBe(bytes);
    const isolated = await child(1);
    expect(isolated.signalCode ?? isolated.exitCode).not.toBeNull();
    expect(spawn).toHaveBeenCalledTimes(2);
  } finally {
    await cleanup();
  }
});

it('evicts an explicitly cancelled cell without poisoning the next lease', async () => {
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
      { name: 'code_exec', arguments: 'await cell.yield_control();await cell.sleep(30000);' },
      ctx
    );
    const { cellId } = started.data as { cellId: string };
    const stopped = await host.executeTool(
      { name: 'code_exec_wait', arguments: { action: 'cancel', cellId } },
      ctx
    );
    expect(stopped.data).toMatchObject({ status: 'cancelled' });
    expect(worker.signalCode ?? worker.exitCode).not.toBeNull();
    expect(await run('observe.text(42)')).toEqual(['42']);
    expect(spawn).toHaveBeenCalledTimes(2);
  } finally {
    await cleanup();
  }
});

it('admits a new execution when earlier owners filled the idle pool', async () => {
  const { run, child, spawn, cleanup } = await fixture();
  try {
    for (const executionId of ['first', 'second', 'third', 'third'])
      await run('1', { executionId });
    expect(spawn).toHaveBeenCalledTimes(3);
    const oldest = await child();
    await vi.waitFor(() => expect(oldest.signalCode ?? oldest.exitCode).not.toBeNull());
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
