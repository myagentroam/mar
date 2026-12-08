import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComputerScriptResult } from '../../src/computer-use/contracts.js';
import { ComputerUseError } from '../../src/computer-use/contracts.js';
import { ComputerUseProvider } from '../../src/computer-use/provider.js';
import type { ComputerAdapter } from '../../src/computer-use/session.js';
import type { ScriptRunResult } from '../../src/computer-use/contracts.js';
import { MarComputerUseProvider } from '../../src/runner/mar-agent/computer-use.js';

function report(overrides: Partial<ComputerScriptResult> = {}): ComputerScriptResult {
  return {
    ok: true,
    value: 'done',
    calls: [],
    console: [],
    consoleTruncated: false,
    elapsedMs: 1,
    driverCalls: 0,
    maxCalls: 100,
    ...overrides
  };
}

class GatedAdapter implements ComputerAdapter {
  scripts = 0;
  timeouts: number[] = [];
  closed = 0;
  failRun: Error | undefined;
  failClose: Error | undefined;
  gate: Promise<void> | undefined;
  run: ScriptRunResult = { report: report(), images: [], uncertain: false };
  preparation: Promise<void> | undefined;

  async runScript(input: {
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
  }): Promise<ScriptRunResult> {
    if (this.preparation !== undefined) await this.preparation;
    if (input.signal.aborted)
      throw new ComputerUseError('COMPUTER_STOPPED_BEFORE_DISPATCH', 'stopped');
    this.scripts += 1;
    this.timeouts.push(input.timeoutMs);
    await this.gate;
    if (this.failRun !== undefined) throw this.failRun;
    return this.run;
  }

  async close(): Promise<void> {
    this.closed += 1;
    if (this.failClose !== undefined) throw this.failClose;
  }
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const providers: ComputerUseProvider[] = [];
afterEach(async () => {
  await Promise.all(providers.splice(0).map((provider) => provider.dispose().catch(() => {})));
});

function setup() {
  const adapter = new GatedAdapter();
  const provider = new ComputerUseProvider(() => true, { createAdapter: () => adapter });
  providers.push(provider);
  const execution = new AbortController();
  return { adapter, provider, execution };
}

async function bind(
  provider: ComputerUseProvider,
  execution: AbortController,
  sessionId = 'session-1'
) {
  const binding = await provider.bind({
    runId: `run-${sessionId}`,
    sessionId,
    mode: 'run',
    enabled: true,
    modelSupportsImages: true,
    signal: execution.signal
  });
  if (binding === undefined) throw new Error('binding unavailable');
  return binding;
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

const codeInput = { code: 'await cua.sleep(10); return "done";', timeoutMs: 30_000, yieldMs: 0 };

describe('Computer Use managed asynchronous tasks', () => {
  it('reports the disabled switch when a remote attachment binds lazily', async () => {
    const createAdapter = vi.fn(() => new GatedAdapter());
    const provider = new MarComputerUseProvider(() => false, { createAdapter });
    try {
      await expect(provider.bindRemote('remote:terminal', signal())).rejects.toMatchObject({
        code: 'COMPUTER_USE_DISABLED'
      });
      expect(createAdapter).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });

  it('reports an explicit pre-dispatch cancellation to the model without a script receipt', async () => {
    const validating = gate();
    const adapter = new GatedAdapter();
    adapter.preparation = validating.promise;
    const provider = new MarComputerUseProvider(() => true, { createAdapter: () => adapter });
    try {
      const binding = await provider.bind({
        runId: 'run-1',
        sessionId: 'session-1',
        mode: 'run',
        enabled: true,
        modelSupportsImages: true
      });
      if (binding === undefined) throw new Error('binding unavailable');
      const exec = await binding.call(
        { name: 'mcp__mar_computer__exec', arguments: codeInput },
        signal()
      );
      const taskId = (exec.data as { readonly taskId: string }).taskId;
      const cancel = await binding.call(
        { name: 'mcp__mar_computer__wait', arguments: { taskId, action: 'cancel', yieldMs: 0 } },
        signal()
      );
      expect(cancel.data).toMatchObject({ status: 'STOPPING' });
      validating.release();
      const result = await binding.call(
        { name: 'mcp__mar_computer__wait', arguments: { taskId, yieldMs: 1_000 } },
        signal()
      );
      expect(result.data).toMatchObject({
        status: 'COMPLETED',
        completed: false,
        stopReason: 'CANCELLED'
      });
      expect(result.data).not.toHaveProperty('script');
      expect(result.content).toBe('Computer Use was cancelled before the script was dispatched.');
      expect(adapter.scripts).toBe(0);
    } finally {
      validating.release();
      await provider.dispose();
    }
  });

  it.each([false, true])(
    'reports a failed action without implying it was not sent (caught=%s)',
    async (caught) => {
      const adapter = new GatedAdapter();
      const message = 'Target was not foreground after the click';
      const error = {
        kind: 'exception',
        code: 'tool_error',
        op: 'click',
        message,
        line: 1,
        driver: null
      };
      adapter.run = {
        report: report({
          ok: caught,
          ...(caught ? {} : { error }),
          driverCalls: 1,
          calls: [{ call: 1, op: 'click', ok: false, detail: message }]
        }),
        images: [],
        uncertain: false
      };
      const provider = new MarComputerUseProvider(() => true, { createAdapter: () => adapter });
      try {
        const binding = await provider.bind({
          runId: 'run-1',
          sessionId: 'session-1',
          mode: 'run',
          enabled: true,
          modelSupportsImages: true
        });
        if (binding === undefined) throw new Error('binding unavailable');
        const result = await binding.call(
          { name: 'mcp__mar_computer__exec', arguments: { code: 'return null;' } },
          signal()
        );
        expect(result.content).toContain(caught ? 'script=ok' : 'script=error');
        expect(result.content).toContain(`#1 click failed: ${message}`);
        expect(result.content).not.toContain('refused');
        if (!caught) expect(result.content).toContain('code=tool_error');
      } finally {
        await provider.dispose();
      }
    }
  );

  it('holds the lease while running and stopping, then releases it without waiting for Run close', async () => {
    const { adapter, provider, execution } = setup();
    const held = gate();
    adapter.gate = held.promise;
    const binding = await bind(provider, execution);
    const running = await binding.call(codeInput, signal());
    expect(running.status).toBe('RUNNING');
    if (running.status !== 'RUNNING') throw new Error('unreachable');
    const other = await bind(provider, execution, 'session-2');
    try {
      await expect(binding.call(codeInput, signal())).rejects.toMatchObject({
        code: 'COMPUTER_SESSION_BUSY'
      });
      await expect(other.call(codeInput, signal())).rejects.toMatchObject({ code: 'DESKTOP_BUSY' });
      await expect(
        binding.wait({ taskId: running.taskId, action: 'cancel', yieldMs: 0 }, signal())
      ).resolves.toMatchObject({ status: 'STOPPING' });
      await expect(other.call(codeInput, signal())).rejects.toMatchObject({ code: 'DESKTOP_BUSY' });
    } finally {
      held.release();
    }
    const settled = await binding.wait(
      { taskId: running.taskId, action: 'poll', yieldMs: 5_000 },
      signal()
    );
    expect(settled.status).toBe('COMPLETED');
    await expect(
      other.call({ code: 'return 1;', timeoutMs: 100 }, signal())
    ).resolves.toMatchObject({
      status: 'COMPLETED'
    });
  });

  it('cancels a dispatched task, awaits the native receipt, and allows a new task', async () => {
    const { adapter, provider, execution } = setup();
    const held = gate();
    adapter.gate = held.promise;
    const binding = await bind(provider, execution);
    const running = await binding.call(codeInput, signal());
    if (running.status !== 'RUNNING') throw new Error('unreachable');
    // Let execution reach the Driver call so cancel tests the dispatched path.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(adapter.scripts).toBe(1);
    const stopping = await binding.wait(
      { taskId: running.taskId, action: 'cancel', yieldMs: 0 },
      signal()
    );
    expect(stopping.status).toBe('STOPPING');
    held.release();
    const settled = await binding.wait(
      { taskId: running.taskId, action: 'poll', yieldMs: 5_000 },
      signal()
    );
    if (settled.status !== 'COMPLETED') throw new Error('unreachable');
    // The script had already run; its own receipt is published, never rewritten.
    expect(settled.script?.ok).toBe(true);
    expect(settled.completed).toBe(false);
    expect(settled.stopReason).toBe('CANCELLED');
    adapter.gate = undefined;
    const second = await binding.call(codeInput, signal());
    if (second.status !== 'RUNNING') throw new Error('unreachable');
    await binding.wait({ taskId: second.taskId, action: 'poll', yieldMs: 5_000 }, signal());
    expect(adapter.scripts).toBe(2);
  });

  it('does not admit a task when the execution was already cancelled', async () => {
    const { adapter, provider, execution } = setup();
    const binding = await bind(provider, execution);
    execution.abort();
    await expect(binding.call(codeInput, signal())).rejects.toMatchObject({
      code: 'COMPUTER_UNAVAILABLE'
    });
    expect(adapter.scripts).toBe(0);
    await expect(
      binding.wait({ taskId: 'x', action: 'poll', yieldMs: 0 }, signal())
    ).rejects.toMatchObject({ code: 'COMPUTER_UNAVAILABLE' });
  });

  it('yields during Driver preparation but holds the lease until the task settles', async () => {
    const { adapter, provider, execution } = setup();
    const validating = gate();
    adapter.preparation = validating.promise;
    const binding = await bind(provider, execution);
    const other = await bind(provider, execution, 'session-2');
    try {
      const running = await binding.call(codeInput, signal());
      expect(running.status).toBe('RUNNING');
      if (running.status !== 'RUNNING') throw new Error('unreachable');
      expect(adapter.scripts).toBe(0);
      await expect(other.call(codeInput, signal())).rejects.toMatchObject({ code: 'DESKTOP_BUSY' });
      validating.release();
      await expect(
        binding.wait({ taskId: running.taskId, action: 'poll', yieldMs: 5_000 }, signal())
      ).resolves.toMatchObject({ status: 'COMPLETED' });
      expect(adapter.closed).toBe(0);
    } finally {
      validating.release();
    }
  });

  it('returns a failure after yielding and lets another Run use the desktop', async () => {
    const { adapter, provider, execution } = setup();
    const held = gate();
    adapter.gate = held.promise;
    adapter.failRun = new ComputerUseError('COMPUTER_RUNTIME_UNAVAILABLE', 'runtime missing');
    const binding = await bind(provider, execution);
    const running = await binding.call(codeInput, signal());
    if (running.status !== 'RUNNING') throw new Error('unreachable');
    held.release();
    await expect(
      binding.wait({ taskId: running.taskId, action: 'poll', yieldMs: 5_000 }, signal())
    ).rejects.toMatchObject({ code: 'COMPUTER_RUNTIME_UNAVAILABLE' });
    adapter.failRun = undefined;
    const other = await bind(provider, execution, 'session-2');
    await expect(
      other.call({ code: 'return 1;', timeoutMs: 100 }, signal())
    ).resolves.toMatchObject({
      status: 'COMPLETED'
    });
  });

  it('forwards the task timeout to the Driver once, independent of the poll wait', async () => {
    const { adapter, provider, execution } = setup();
    const binding = await bind(provider, execution);
    await binding.call({ code: 'return 1;', timeoutMs: 1_234, yieldMs: 5_000 }, signal());
    // The deadline belongs to the script call; a later poll never extends it.
    expect(adapter.timeouts).toEqual([1_234]);
  });

  it('reset cancels a dispatched task and blocks binds until cleanup drained', async () => {
    const { adapter, provider, execution } = setup();
    const held = gate();
    adapter.gate = held.promise;
    const binding = await bind(provider, execution);
    const running = await binding.call(codeInput, signal());
    if (running.status !== 'RUNNING') throw new Error('unreachable');
    // Let the task reach the Driver so cleanup has an adapter to close.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(adapter.scripts).toBe(1);
    const reset = provider.reset();
    await expect(
      provider.bind({
        runId: 'run-without-desktop',
        sessionId: 'session-without-desktop',
        mode: 'run',
        enabled: false,
        modelSupportsImages: true
      })
    ).resolves.toBeUndefined();
    // A bind while the reset is unfinished does not slip past cleanup.
    await expect(
      provider.bind({
        runId: 'run-session-1',
        sessionId: 'session-1',
        mode: 'run',
        enabled: true,
        modelSupportsImages: true
      })
    ).rejects.toMatchObject({ code: 'COMPUTER_UNAVAILABLE' });
    held.release();
    await reset;
    expect(adapter.closed).toBe(1);
    await expect(
      binding.wait({ taskId: running.taskId, action: 'poll', yieldMs: 0 }, signal())
    ).rejects.toMatchObject({ code: 'COMPUTER_UNAVAILABLE' });
  });

  it('retains the primary result and reports cleanup failure on close', async () => {
    const { adapter, provider, execution } = setup();
    adapter.failClose = new Error('close failed');
    const binding = await bind(provider, execution);
    const settled = await binding.call(
      { code: 'return "done";', timeoutMs: 5_000, yieldMs: 5_000 },
      signal()
    );
    if (settled.status !== 'COMPLETED') throw new Error('unreachable');
    // The finished receipt stands; teardown failure is reported separately.
    expect(settled.script?.ok).toBe(true);
    expect(settled.outcome).toBe('SUCCEEDED');
    await expect(provider.releaseSession('session-1')).rejects.toMatchObject({
      code: 'COMPUTER_CLEANUP_FAILED'
    });
    await expect(binding.call(codeInput, signal())).rejects.toMatchObject({
      code: 'COMPUTER_UNAVAILABLE'
    });
  });

  it('validates wait input and isolates task ids between bindings', async () => {
    const { adapter, provider, execution } = setup();
    const held = gate();
    adapter.gate = held.promise;
    const first = await bind(provider, execution, 'session-1');
    const running = await first.call({ ...codeInput, yieldMs: 0 }, signal());
    if (running.status !== 'RUNNING') throw new Error('unreachable');
    // Only the owning binding knows the task; a foreign binding gets a stable
    // not-found code, never another binding's result.
    const foreign = await bind(provider, execution, 'session-2');
    await expect(
      foreign.wait({ taskId: running.taskId, action: 'poll', yieldMs: 0 }, signal())
    ).rejects.toMatchObject({ code: 'COMPUTER_TASK_NOT_FOUND' });
    held.release();
    const done = await first.wait(
      { taskId: running.taskId, action: 'poll', yieldMs: 5_000 },
      signal()
    );
    if (done.status !== 'COMPLETED') throw new Error('unreachable');
    // An unknown task id in the same binding is also not-found.
    await expect(
      first.wait({ taskId: 'cu_missing', action: 'poll', yieldMs: 0 }, signal())
    ).rejects.toMatchObject({ code: 'COMPUTER_TASK_NOT_FOUND' });
  });
});
