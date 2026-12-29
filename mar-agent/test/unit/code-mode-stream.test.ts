import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AgentError } from '../../src/error.js';
import {
  directLocalProcessExecutor,
  signalProcessTree
} from '../../src/host/local-process-executor.js';
import { TOOL_EXECUTION_LIMITS } from '../../src/tools/execution-limits.js';
import { CodeModeTool } from '../../src/tools/code-mode/index.js';
import { CodeCells } from '../../src/tools/code-mode/cells.js';
import type { ToolExecutionContext } from '../../src/tools/contracts.js';
import { WorkspacePathResolver } from '../../src/tools/shared/path-resolver.js';
import { readToolDefinition } from '../../src/tools/local/read.js';
import { applyPatchToolDefinition } from '../../src/tools/local/apply-patch.js';

type Invoke = NonNullable<ToolExecutionContext['codeMode']>['invoke'];
async function run(code: string, invoke: Invoke, signal = new AbortController().signal) {
  const root = await mkdtemp(join(tmpdir(), 'mar-stream-'));
  const runner = new CodeModeTool(
    new WorkspacePathResolver(root),
    undefined,
    directLocalProcessExecutor,
    signalProcessTree
  );
  try {
    return await runner.execute(code, {
      mode: 'run',
      sessionId: 'session',
      executionId: 'execution',
      signal,
      codeMode: {
        tools: [
          readToolDefinition,
          applyPatchToolDefinition,
          { ...readToolDefinition, name: 'echo' }
        ],
        invoke
      }
    });
  } finally {
    await runner.dispose();
    await rm(root, { recursive: true, force: true });
  }
}

describe('Code Mode tool streams', () => {
  it('lazily adapts a one-shot result once and keeps ordinary await and original observations', async () => {
    const invoke = vi.fn<Invoke>(async () => ({ content: 'ok' }));
    const result = await run(
      `
      tools.read.stream({unused:true});
      const events = tools.read.stream({});
      for await (const e of events) { observe.text(e.type); observe.result(e.result); }
      for await (const e of events) throw Error('replayed');
      observe.result(await tools.read({}));`,
      invoke
    );
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1]).toHaveLength(2);
    expect(result.observations).toMatchObject([
      { type: 'value', value: 'result' },
      { type: 'tool_result', result: { content: 'ok' } },
      { type: 'tool_result', result: { content: 'ok' } }
    ]);
  });

  it('delivers data before completion without implicit observations then keeps the original result', async () => {
    const gate = Promise.withResolvers<void>();
    const result = await run(
      `
      const parts = [];
      for await (const e of tools.read.stream({})) {
        if (e.type === 'result') { observe.result(e.result); break; }
        parts.push(e.data.text);
        if (parts.length === 1) await tools.read({ack:true});
      }
      observe.text(parts.join(''));`,
      async (_call, signal, emit) => {
        if (!emit) {
          gate.resolve();
          return { content: 'ack' };
        }
        emit({ text: 'a🌏' });
        signal.addEventListener('abort', () => gate.reject(signal.reason), { once: true });
        await gate.promise;
        emit({ text: 'b' });
        return { content: 'done' };
      },
      AbortSignal.timeout(4000)
    );
    expect(result.observations).toMatchObject([
      { type: 'tool_result', result: { content: 'done' } },
      { type: 'value', value: 'a🌏b' }
    ]);
  });

  it('allows a nested exclusive call to wait for the producer and closes early without replay or cancellation', async () => {
    const order: string[] = [];
    const result = await run(
      `
      for await (const e of tools.read.stream({})) {
        observe.text(e.data);
        await tools.apply_patch('fixture');
        break;
      }`,
      async (call, signal, emit) => {
        order.push(call.name);
        if (emit) {
          emit('first');
          for (let i = 0; i < 100; i++) emit('queued');
          signal.throwIfAborted();
          order.push('finished');
        }
        return { content: 'ok' };
      }
    );
    expect(order).toEqual(['read', 'finished', 'apply_patch']);
    expect(result.observations).toMatchObject([{ type: 'value', value: 'first' }]);
  });

  it('throws the original tool error after data and does not retry permission failures', async () => {
    const invoke = vi.fn<Invoke>(async (call, _signal, emit) => {
      if (call.name === 'apply_patch')
        throw new AgentError('MAR_AGENT_APPROVAL_REJECTED', 'denied');
      emit?.('partial');
      throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'invalid');
    });
    const result = await run(
      `
      try { for await (const e of tools.read.stream({})) observe.text(e.data); }
      catch (error) { observe.result(error); }
      for await (const e of tools.apply_patch.stream('fixture')) observe.text(e.result.data.error);`,
      invoke
    );
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(result.observations).toMatchObject([
      { value: 'partial' },
      { type: 'tool_result', outcome: 'failed' },
      { value: 'MAR_AGENT_APPROVAL_REJECTED' }
    ]);
  });

  it('rejects an abandoned stream even after its tool has finished', async () => {
    await expect(
      run('await tools.read.stream({}).next();', async (_, _signal, emit) => {
        emit?.(42);
        return { content: 'ok' };
      })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_INCOMPLETE' });
  });

  it('detaches a pending first pull even when return precedes the worker dispatch', async () => {
    const release = Promise.withResolvers<void>();
    const result = await run(
      `const it = tools.read.stream({});
      const pending = it.next();
      await it.return();
      observe.text((await pending).done);
      await tools.read({ack:true});`,
      async (call, signal, emit) => {
        if ('ack' in (call.arguments as object)) release.resolve();
        else {
          signal.addEventListener('abort', () => release.reject(signal.reason), { once: true });
          await release.promise;
          emit?.('x'.repeat(TOOL_EXECUTION_LIMITS.codeMaxStreamBytes + 1));
        }
        return { content: 'done' };
      },
      AbortSignal.timeout(4000)
    );
    expect(result.observations).toMatchObject([{ value: 'true' }]);
  });

  it('keeps concurrent streams independent, including queued pulls and null data', async () => {
    const result = await run(
      `
      const collect = async n => {
        const it = tools.echo.stream({n});
        const entries = await Promise.all([it.next(),it.next(),it.next(),it.next()]);
        return entries.map(x => x.done ? 'end' : x.value);
      };
      observe.text(await Promise.all([collect(1),collect(2)]));`,
      async (call, _, emit) => {
        emit?.(call.arguments);
        emit?.(null);
        return { content: 'ok' };
      }
    );
    expect(result.observations).toMatchObject([
      {
        value: JSON.stringify(
          [1, 2].map((n) => [
            { type: 'data', data: { n } },
            { type: 'data', data: null },
            { type: 'result', result: { content: 'ok' } },
            'end'
          ])
        )
      }
    ]);
  });

  it('fails on stream overflow rather than completing with missing chunks', async () => {
    await expect(
      run('for await (const e of tools.read.stream({})) {}', async (_, _signal, emit) => {
        emit?.('x'.repeat(TOOL_EXECUTION_LIMITS.codeMaxStreamBytes + 1));
        return { content: 'ok' };
      })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_OUTPUT_LIMIT' });
  });

  it('closes delivery synchronously on break and waits for the live producer before finishing', async () => {
    const release = Promise.withResolvers<void>();
    let joined = false;
    const result = await run(
      `
      for await (const e of tools.read.stream({})) {
        observe.text(e.data);
        break;
      }
      await tools.read({ack:true});`,
      async (_, signal, emit) => {
        if (!emit) {
          release.resolve();
          return { content: 'ack' };
        }
        signal.addEventListener('abort', () => release.reject(signal.reason), { once: true });
        emit('first');
        await release.promise;
        // This would exceed the stream budget if still subscribed.
        emit('x'.repeat(TOOL_EXECUTION_LIMITS.codeMaxStreamBytes + 1));
        signal.throwIfAborted();
        joined = true;
        return { content: 'ok' };
      },
      AbortSignal.timeout(4000)
    );
    expect(joined).toBe(true);
    expect(result.observations).toMatchObject([{ value: 'first' }]);
  });

  it('aborts a live stream with its cell and ignores late producer calls', async () => {
    const controller = new AbortController();
    const ready = Promise.withResolvers<void>();
    const result = run(
      'for await (const e of tools.read.stream({})) {}',
      async (_, signal, emit) => {
        const cancelled = Promise.withResolvers<void>();
        signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
        emit?.('first');
        ready.resolve();
        await cancelled.promise;
        emit?.('late');
        signal.throwIfAborted();
        return { content: 'ok' };
      },
      controller.signal
    );
    await ready.promise;
    controller.abort(new AgentError('MAR_AGENT_CODE_CANCELLED', 'cancelled'));
    await expect(result).rejects.toMatchObject({ code: 'MAR_AGENT_CODE_CANCELLED' });
  });

  it('drains only explicit observations at the wait timeout and does not repeat them on completion', async () => {
    const cells = new CodeCells();
    const release = Promise.withResolvers<void>();
    const ctx: ToolExecutionContext = {
      sessionId: 'session',
      executionId: 'execution',
      mode: 'run',
      signal: new AbortController().signal
    };
    vi.useFakeTimers();
    try {
      const pending = cells.start(
        '// @options: {"yieldMs":10000}\n1',
        ctx,
        async (_, __, output) => {
          output.observe({ id: 'first', type: 'value', format: 'text', value: 'before' });
          await release.promise;
          output.observe({ id: 'second', type: 'value', format: 'text', value: 'after' });
          return { content: '' };
        }
      );
      await vi.advanceTimersByTimeAsync(10000 + TOOL_EXECUTION_LIMITS.codeYieldGraceMs);
      const snapshot = await pending;
      expect(snapshot.data).toMatchObject({ status: 'running', waitOutcome: 'timeout' });
      expect(snapshot.observations).toMatchObject([{ value: 'before' }]);
      release.resolve();
      const done = await cells.wait({ cellId: (snapshot.data as { cellId: string }).cellId }, ctx);
      expect(done.observations).toMatchObject([{ value: 'after' }]);
    } finally {
      release.resolve();
      await cells.dispose();
      vi.useRealTimers();
    }
  });
});
